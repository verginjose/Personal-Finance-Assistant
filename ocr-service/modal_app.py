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
from uuid import uuid4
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


def elapsed_ms(start: float) -> float:
    return (time.monotonic() - start) * 1000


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
        started = time.monotonic()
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
        self._log.info("OCR snapshot build_ms=%.1f", elapsed_ms(started))

    @modal.enter(snap=False)
    async def connect_runtime(self) -> None:
        started = time.monotonic()
        # Snapshot clones must never share identifiers or network clients.
        self._worker_id = uuid4().hex
        import httpx

        self._main.http_client = httpx.AsyncClient(
            limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
            timeout=30.0,
        )
        self._broker = None
        # Both operations use independent clients. Finish both before parsing.
        await asyncio.gather(
            self._main._refresh_rates(),
            self._open_broker(f"worker_id={self._worker_id} phase=init"),
        )
        self._log.info("Varavu Modal GPU OCR worker ready worker_id=%s init_ms=%.1f",
                       self._worker_id, elapsed_ms(started))

    @modal.exit()
    async def shutdown(self) -> None:
        await self._close_broker()
        main = getattr(self, "_main", None)
        if main is None:
            return
        if main.http_client is not None:
            await main.http_client.aclose()
            main.http_client = None
        if main.ocr_engine is not None:
            await asyncio.to_thread(main.ocr_engine.close)
            main.ocr_engine = None

    async def _close_broker(self) -> None:
        broker = getattr(self, "_broker", None)
        self._broker = None
        if broker is not None:
            await broker[0].close()

    async def _open_broker(self, context: str, *, repair: bool = False) -> None:
        import aio_pika

        rabbitmq_url = os.environ.get("RABBITMQ_URL", "").strip()
        if not rabbitmq_url:
            raise RuntimeError("RABBITMQ_URL is not configured in varavu-ocr-secret")

        started = time.monotonic()
        connection = await aio_pika.connect_robust(rabbitmq_url)
        try:
            connect_ms = elapsed_ms(started)
            started = time.monotonic()
            channel = await connection.channel(
                publisher_confirms=True, on_return_raises=True,
            )
            await channel.set_qos(prefetch_count=1)

            channel_ms = elapsed_ms(started)
            started = time.monotonic()
            if repair:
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
            else:
                # Command Service declares and binds the durable topology before
                # publishing. Local handles avoid eight broker round trips.
                events_exchange = await channel.get_exchange("finance-events", ensure=False)
                dlx_exchange = await channel.get_exchange("finance-events-dlx", ensure=False)
                jobs_queue = await channel.get_queue("ocr-jobs", ensure=False)

            self._log.info(
                "OCR broker %s repair=%s connect_ms=%.1f channel_ms=%.1f queues_ms=%.1f",
                context, repair, connect_ms, channel_ms, elapsed_ms(started),
            )
            self._broker = connection, channel, jobs_queue, events_exchange, dlx_exchange
        except BaseException:
            await connection.close()
            raise

    @modal.method()
    async def drain_queue(self) -> dict:
        import aio_pika

        context = f"worker_id={self._worker_id} invocation_id={modal.current_function_call_id()}"
        counts = {"processed": 0}
        try:
            await self._drain(context, counts)
        except (aio_pika.exceptions.ChannelNotFoundEntity, aio_pika.exceptions.PublishError):
            pass
        except aio_pika.exceptions.ChannelInvalidStateError as exc:
            # Rejecting a delivery on a channel closed for a missing exchange
            # can mask the original broker error.
            if not isinstance(exc.__context__, aio_pika.exceptions.ChannelNotFoundEntity):
                raise
        else:
            return counts

        self._log.warning("OCR repairing missing AMQP topology %s", context)
        await self._open_broker(context, repair=True)
        await self._drain(context, counts)
        return counts

    async def _drain(self, context: str, counts: dict) -> None:
        import aio_pika

        # Modal runs one input at a time per container. Never share a delivery
        # across invocations or retry an in-flight publish on a new channel.
        if self._broker is not None:
            connection, channel, *_ = self._broker
            if connection.is_closed or not connection.connected.is_set() or channel.is_closed:
                await self._close_broker()
        if self._broker is None:
            await self._open_broker(context)
        _, _, jobs_queue, events_exchange, dlx_exchange = self._broker
        try:
            idle_polls = 0
            retried_get = False
            while idle_polls < 2:
                started = time.monotonic()
                try:
                    message = await jobs_queue.get(fail=False, timeout=5.0)
                except aio_pika.exceptions.ChannelNotFoundEntity:
                    raise
                except (aio_pika.exceptions.AMQPError, OSError, asyncio.TimeoutError):
                    if retried_get:
                        raise
                    # A half-open socket may pass the initial health check.
                    # Closing requeues any unacknowledged delivery.
                    retried_get = True
                    self._log.warning("OCR get reconnect %s", context)
                    await self._close_broker()
                    await self._open_broker(context)
                    _, _, jobs_queue, events_exchange, dlx_exchange = self._broker
                    continue
                get_ms = elapsed_ms(started)
                if message is None:
                    self._log.info("OCR empty poll %s get_ms=%.1f", context, get_ms)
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
                            "publish_to_receive_ms=%s redelivered=%s %s get_ms=%.1f",
                            receipt_id, received_at_ms, delivery_ms, message.redelivered,
                            context, get_ms,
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

                        started = time.monotonic()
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
                            self._log.error("Bill parsing failed for %s: %s", receipt_id, type(parse_err).__name__)
                            payload = {
                                "userId": user_id,
                                "receiptId": receipt_id,
                                "isBatch": is_batch,
                                "status": "ERROR",
                                "message": f"Failed to parse bill: {parse_err}",
                            }

                        parse_ms = elapsed_ms(started)
                        started = time.monotonic()
                        await events_exchange.publish(
                            aio_pika.Message(
                                body=json.dumps(payload).encode("utf-8"),
                                content_type="application/json",
                                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                            ),
                            routing_key="ocr.result", mandatory=True,
                        )
                        counts["processed"] += 1
                        self._log.info(
                            "Published OCR result for receipt %s %s status=%s "
                            "parse_ms=%.1f result_publish_ms=%.1f",
                            receipt_id, context, payload["status"], parse_ms, elapsed_ms(started),
                        )
                    except (aio_pika.exceptions.PublishError, aio_pika.exceptions.ChannelNotFoundEntity):
                        # Let message.process requeue the original before recovery.
                        raise
                    except Exception as err:
                        self._log.error("Parking failed OCR job %s error=%s", context, type(err).__name__)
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
                            routing_key="ocr.job.dead", mandatory=True,
                        )
        except BaseException:
            await self._close_broker()
            raise


with wake_image.imports():
    from fastapi import HTTPException, Request


@app.function(
    image=wake_image,
    secrets=[modal.Secret.from_name("varavu-ocr-secret")],
)
@modal.fastapi_endpoint(method="POST", label="varavu-ocr-wake")
async def wake(request: Request):
    started = time.monotonic()
    token = os.environ.get("INTERNAL_API_TOKEN", "")
    if not token:
        raise HTTPException(status_code=503, detail="INTERNAL_API_TOKEN is not configured")
    presented = request.headers.get("x-internal-token", "")
    if not hmac.compare_digest(presented, token):
        raise HTTPException(status_code=401, detail="Unauthorized")

    spawning = time.monotonic()
    call = await VaravuOCR().drain_queue.spawn.aio()
    print(
        f"OCR wake invocation_id={call.object_id} spawn_ms={elapsed_ms(spawning):.1f} "
        f"wake_ms={elapsed_ms(started):.1f}", flush=True,
    )
    return {"status": "queued"}
