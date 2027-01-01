"""Serverless GPU OCR worker for Varavu on Modal, driven by CloudAMQP RabbitMQ.

Architecture (preserves Varavu's RabbitMQ event-driven flow):
  1. command-service publishes jobs to CloudAMQP (exchange `finance-events`, queue `ocr-jobs`)
     and fires a lightweight POST to `varavu-ocr-wake`.
  2. `wake` (CPU-only) spawns `VaravuOCR.drain_queue` on an NVIDIA T4 GPU.
  3. `VaravuOCR.drain_queue` consumes `ocr-jobs`, runs PaddleOCR on GPU, publishes results
     to `ocr-results` (routing key `ocr.result`), and exits once the queue is empty so Modal
     scales back to zero after `scaledown_window`.
  4. command-service consumes `ocr-results` and delivers the live SSE notification.

Deploy once from the repository root:
    uvx modal setup
    uvx modal secret create varavu-ocr-secret \
        RABBITMQ_URL="amqps://<user>:<pass>@<host>/<vhost>" \
        INTERNAL_API_TOKEN="<same token as OCI .env>"
    uvx modal deploy ocr-service/modal_app.py
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import sys
import time
from pathlib import Path

import modal

APP_DIR = Path(__file__).resolve().parent / "app"

app = modal.App("varavu-ocr")
model_volume = modal.Volume.from_name("varavu-paddle-models", create_if_missing=True)

wake_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]")

gpu_image = (
    modal.Image.from_registry(
        "nvidia/cuda:12.6.3-cudnn-runtime-ubuntu22.04",
        add_python="3.11",
    )
    .apt_install("libgl1", "libglib2.0-0", "libgomp1")
    .pip_install(
        "paddlepaddle-gpu==3.2.1",
        index_url="https://www.paddlepaddle.org.cn/packages/stable/cu126/",
    )
    .pip_install(
        "paddleocr==2.8.1",
        "opencv-python-headless==4.10.0.84",
        "fastapi==0.168.1",
        "starlette==1.10.0",
        "python-multipart==0.0.34",
        "numpy==1.26.4",
        "httpx==0.27.2",
        "pymupdf==1.24.11",
        "cachetools==5.5.0",
        "aio-pika==9.4.1",
        "minio==7.2.7",
    )
    .env(
        {
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUNBUFFERED": "1",
            "PADDLEOCR_HOME": "/root/.paddleocr",
            "FLAGS_fraction_of_gpu_memory_to_use": "0.65",
            "OCR_DEVICE": "gpu",
            "OCR_BACKEND": "paddle",
            "OCR_MODEL_PROFILE": "legacy",
            "OCR_IDLE_SECONDS": "0",
        }
    )
    .add_local_dir(APP_DIR, remote_path="/srv/app")
)


@app.cls(
    gpu="T4",
    image=gpu_image,
    secrets=[modal.Secret.from_name("varavu-ocr-secret")],
    volumes={"/root/.paddleocr": model_volume},
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
    scaledown_window=15,
    timeout=300,
    max_containers=2,
)
class VaravuOCR:
    @modal.enter(snap=True)
    async def load_models(self) -> None:
        if "/srv/app" not in sys.path:
            sys.path.insert(0, "/srv/app")

        import main
        from ocr_runtime import OCRRuntime

        self._main = main
        self._log = logging.getLogger("varavu.modal_ocr")

        # Keep network clients out of the snapshot; only warm CUDA + PaddleOCR here.
        main.ocr_engine = OCRRuntime()
        await asyncio.to_thread(main.ocr_engine.warmup)
        model_volume.commit()

    @modal.enter(snap=False)
    async def connect_runtime(self) -> None:
        import httpx

        self._main.http_client = httpx.AsyncClient(
            limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
            timeout=30.0,
        )
        await self._main._refresh_rates()
        self._log.info("Varavu Modal GPU OCR worker ready")

    @modal.exit()
    async def shutdown(self) -> None:
        main = getattr(self, "_main", None)
        if main is None:
            return
        if main.http_client is not None:
            await main.http_client.aclose()
            main.http_client = None
        if main.ocr_engine is not None:
            await asyncio.to_thread(main.ocr_engine.close)
            main.ocr_engine = None

    @modal.method()
    async def drain_queue(self) -> dict:
        import aio_pika

        rabbitmq_url = os.environ.get("RABBITMQ_URL", "").strip()
        if not rabbitmq_url:
            raise RuntimeError("RABBITMQ_URL is not configured in varavu-ocr-secret")

        processed = 0
        connection = await aio_pika.connect_robust(rabbitmq_url)
        try:
            channel = await connection.channel()
            await channel.set_qos(prefetch_count=1)

            events_exchange = await channel.declare_exchange(
                "finance-events", aio_pika.ExchangeType.TOPIC, durable=True
            )
            dlx_exchange = await channel.declare_exchange(
                "finance-events-dlx", aio_pika.ExchangeType.DIRECT, durable=True
            )

            jobs_queue = await channel.declare_queue("ocr-jobs", durable=True)
            await jobs_queue.bind(events_exchange, routing_key="ocr.job")

            results_queue = await channel.declare_queue("ocr-results", durable=True)
            await results_queue.bind(events_exchange, routing_key="ocr.result")

            dead_queue = await channel.declare_queue("ocr-jobs-dead", durable=True)
            await dead_queue.bind(dlx_exchange, routing_key="ocr.job.dead")

            idle_polls = 0
            while idle_polls < 2:
                message = await jobs_queue.get(fail=False, timeout=5.0)
                if message is None:
                    idle_polls += 1
                    if idle_polls < 2:
                        await asyncio.sleep(2.0)
                    continue
                received_at_ms = time.time_ns() // 1_000_000
                idle_polls = 0

                async with message.process(requeue=True):
                    try:
                        body = json.loads(message.body.decode("utf-8"))
                        user_id = body.get("userId")
                        receipt_id = body.get("receiptId")
                        published_at_ms = (message.headers or {}).get("x-published-at-ms")
                        # Includes worker startup and queue wait. Clock skew can make this negative.
                        delivery_ms = None
                        if type(published_at_ms) is int:
                            delivery_ms = received_at_ms - published_at_ms
                        self._log.info(
                            "Received OCR job receipt_id=%s received_at_ms=%d "
                            "publish_to_receive_ms=%s redelivered=%s",
                            receipt_id, received_at_ms, delivery_ms, message.redelivered,
                        )
                        object_name = body.get("objectName", "receipt.png")
                        is_batch = str(body.get("isBatch", "false")).lower() == "true"
                        target_currency = body.get("targetCurrency") or "INR"
                        file_b64 = body.get("fileBase64")
                        if not file_b64:
                            raise ValueError("Missing fileBase64 in ocr-jobs message")
                        data = base64.b64decode(file_b64)

                        content_type = body.get("contentType") or (
                            "application/pdf"
                            if object_name.lower().endswith(".pdf")
                            else "text/csv"
                            if object_name.lower().endswith(".csv")
                            else "image/jpeg"
                        )

                        try:
                            result = await self._main._parse_bill(
                                user_id,
                                data,
                                object_name,
                                content_type,
                                is_batch,
                                target_currency,
                            )
                            payload = {
                                "userId": user_id,
                                "receiptId": receipt_id,
                                "isBatch": is_batch,
                                "status": "SUCCESS",
                                "data": result,
                                "message": "Bill parsed successfully",
                            }
                        except Exception as parse_err:
                            self._log.error("Bill parsing failed for %s: %s", receipt_id, parse_err)
                            payload = {
                                "userId": user_id,
                                "receiptId": receipt_id,
                                "isBatch": is_batch,
                                "status": "ERROR",
                                "message": f"Failed to parse bill: {parse_err}",
                            }

                        await events_exchange.publish(
                            aio_pika.Message(
                                body=json.dumps(payload).encode("utf-8"),
                                content_type="application/json",
                                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                            ),
                            routing_key="ocr.result",
                        )
                        processed += 1
                        self._log.info("Published OCR result for receipt %s", receipt_id)
                    except Exception as err:
                        self._log.exception("Parking failed OCR job on ocr-jobs-dead")
                        headers = dict(message.headers or {})
                        headers["x-ocr-parked-reason"] = str(err)
                        headers["x-ocr-parked-at"] = time.strftime(
                            "%Y-%m-%dT%H:%M:%SZ", time.gmtime()
                        )
                        await dlx_exchange.publish(
                            aio_pika.Message(
                                body=message.body,
                                headers=headers,
                                content_type=message.content_type or "application/json",
                                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                            ),
                            routing_key="ocr.job.dead",
                        )
        finally:
            await connection.close()

        return {"processed": processed}


with wake_image.imports():
    from fastapi import HTTPException, Request


@app.function(
    image=wake_image,
    secrets=[modal.Secret.from_name("varavu-ocr-secret")],
)
@modal.fastapi_endpoint(method="POST", label="varavu-ocr-wake")
async def wake(request: Request):
    token = os.environ.get("INTERNAL_API_TOKEN", "")
    if not token:
        raise HTTPException(status_code=503, detail="INTERNAL_API_TOKEN is not configured")
    presented = request.headers.get("x-internal-token", "")
    if not hmac.compare_digest(presented, token):
        raise HTTPException(status_code=401, detail="Unauthorized")

    VaravuOCR().drain_queue.spawn()
    return {"status": "queued"}
