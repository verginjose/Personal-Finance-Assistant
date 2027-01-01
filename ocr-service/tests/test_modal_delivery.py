"""Offline checks of the Modal entry points, with no GPU or broker required."""

import asyncio
import importlib.util
import logging
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch


class MissingEntity(ConnectionError):
    pass


class Unroutable(Exception):
    pass


def load_worker():
    modal = MagicMock()
    for decorator in (modal.App.return_value.cls, modal.App.return_value.function,
                      modal.enter, modal.exit, modal.method, modal.fastapi_endpoint):
        decorator.return_value = lambda fn: fn
    spec = importlib.util.spec_from_file_location(
        "worker", Path(__file__).resolve().parents[1] / "modal_app.py"
    )
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, modal=modal, fastapi=MagicMock()):
        spec.loader.exec_module(module)
    return module


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.module = load_worker()
        self.worker = self.module.VaravuOCR()
        self.worker._worker_id = "worker"
        self.worker._broker = None
        self.worker._log = logging.getLogger("test.delivery")
        self.worker._main = SimpleNamespace(
            _parse_bill=AsyncMock(return_value={}), http_client=None, ocr_engine=None
        )
        self.queue = AsyncMock()
        self.queue.get.return_value = None
        self.events, self.dead = AsyncMock(), AsyncMock()
        self.channel = AsyncMock(is_closed=False)
        self.channel.declare_exchange.side_effect = lambda name, *a, **kw: (
            self.dead if name.endswith("-dlx") else self.events
        )
        self.channel.get_exchange.side_effect = self.channel.declare_exchange.side_effect
        self.channel.get_queue.return_value = self.queue
        self.channel.declare_queue.return_value = self.queue
        self.connection = MagicMock(is_closed=False, close=AsyncMock())
        self.connection.channel = AsyncMock(return_value=self.channel)
        self.connect = AsyncMock(return_value=self.connection)
        pika = MagicMock(connect_robust=self.connect)
        pika.exceptions.AMQPError = ConnectionError
        pika.exceptions.PublishError = Unroutable
        pika.exceptions.ChannelNotFoundEntity = MissingEntity
        pika.exceptions.ChannelInvalidStateError = RuntimeError
        for override in (
            patch.dict(sys.modules, aio_pika=pika),
            patch.dict(os.environ, RABBITMQ_URL="amqp://test"),
            patch.object(self.module, "asyncio", SimpleNamespace(
                sleep=AsyncMock(), TimeoutError=TimeoutError, gather=asyncio.gather,
            )),
        ):
            override.start()
            self.addCleanup(override.stop)

    async def test_warm_reuse_and_shutdown(self):
        for _ in range(2):
            await self.worker.drain_queue()
        self.connect.assert_awaited_once()
        self.connection.channel.assert_awaited_once_with(
            publisher_confirms=True, on_return_raises=True,
        )
        self.channel.declare_exchange.assert_not_awaited()
        self.channel.declare_queue.assert_not_awaited()
        self.channel.get_queue.assert_awaited_once_with("ocr-jobs", ensure=False)
        self.channel.get_exchange.assert_any_await("finance-events", ensure=False)
        self.channel.get_exchange.assert_any_await("finance-events-dlx", ensure=False)
        self.connection.close.assert_not_awaited()
        await self.worker.shutdown()
        self.connection.close.assert_awaited_once()

    async def test_closed_channel_is_replaced(self):
        await self.worker.drain_queue()
        self.channel.is_closed = True
        replacement = AsyncMock(is_closed=False)
        replacement.get_queue.return_value = self.queue
        self.connection.channel.return_value = replacement
        await self.worker.drain_queue()
        self.assertEqual(self.connect.await_count, 2)
        self.connection.close.assert_awaited_once()

    async def test_broken_get_retries_only_once(self):
        self.queue.get.side_effect = ConnectionError()
        with self.assertRaises(ConnectionError):
            await self.worker.drain_queue()
        self.assertEqual(self.connect.await_count, 2)
        self.assertEqual(self.connection.close.await_count, 2)
        self.assertIsNone(self.worker._broker)

    def delivery(self):
        msg = MagicMock(
            body=b'{"receiptId":"r","fileBase64":"YQ==","objectName":"a.csv"}',
            headers={}, redelivered=False,
        )
        self.queue.get.side_effect = [msg, None, None]
        return msg

    async def test_result_and_missing_timestamp(self):
        msg = self.delivery()
        with self.assertLogs("test.delivery") as logs:
            self.assertEqual(await self.worker.drain_queue(), {"processed": 1})
        self.assertIn("publish_to_receive_ms=None", str(logs.output))
        self.events.publish.assert_awaited_once()
        msg.process.assert_called_once_with(requeue=True)
        msg.process.return_value.__aexit__.assert_awaited_once_with(None, None, None)

    async def test_failed_parking_propagates_for_requeue(self):
        msg = self.delivery()
        self.events.publish.side_effect = ConnectionError()
        self.dead.publish.side_effect = ConnectionError()
        with self.assertRaises(ConnectionError):
            await self.worker.drain_queue()
        self.events.publish.assert_awaited_once()
        self.dead.publish.assert_awaited_once()
        self.assertIs(msg.process.return_value.__aexit__.await_args.args[0], ConnectionError)
        self.assertIsNone(self.worker._broker)

    async def test_wake_awaits_spawn(self):
        request = SimpleNamespace(headers={"x-internal-token": "test"})
        with patch.dict(os.environ, INTERNAL_API_TOKEN="test"), patch.object(
            self.module, "VaravuOCR"
        ) as worker:
            spawn = worker.return_value.drain_queue.spawn
            spawn.aio = AsyncMock(return_value=SimpleNamespace(object_id="call"))
            self.assertEqual(await self.module.wake(request), {"status": "queued"})
            spawn.aio.assert_awaited_once_with()
            spawn.assert_not_called()

    async def test_cold_setup_overlaps_rates_and_connect(self):
        fetching, connecting = asyncio.Event(), asyncio.Event()

        async def fetch():
            fetching.set()
            await connecting.wait()

        async def connect(url):
            connecting.set()
            await fetching.wait()
            return self.connection

        self.worker._main._refresh_rates = fetch
        self.connect.side_effect = connect
        with patch.dict(sys.modules, httpx=MagicMock()):
            await asyncio.wait_for(self.worker.connect_runtime(), timeout=1)
        await self.worker.drain_queue()
        self.connect.assert_awaited_once()

    async def test_missing_jobs_queue_repairs_all_routes(self):
        self.queue.get.side_effect = [MissingEntity(), None, None]
        await self.worker.drain_queue()
        self.assertEqual(self.channel.declare_exchange.await_count, 2)
        for name in ("ocr-jobs", "ocr-results", "ocr-jobs-dead"):
            self.channel.declare_queue.assert_any_await(name, durable=True)
        self.queue.bind.assert_any_await(self.events, routing_key="ocr.job")
        self.queue.bind.assert_any_await(self.events, routing_key="ocr.result")
        self.queue.bind.assert_any_await(self.dead, routing_key="ocr.job.dead")

    async def test_unroutable_result_requeues_before_repair(self):
        first = self.delivery()
        second = self.delivery()
        second.redelivered = True
        self.queue.get.side_effect = [first, second, None, None]
        self.events.publish.side_effect = [Unroutable(), None]
        self.assertEqual(await self.worker.drain_queue(), {"processed": 1})
        self.assertTrue(self.events.publish.await_args.kwargs["mandatory"])
        first.process.assert_called_once_with(requeue=True)
        self.assertIs(first.process.return_value.__aexit__.await_args.args[0], Unroutable)
        second.process.return_value.__aexit__.assert_awaited_once_with(None, None, None)
        self.dead.publish.assert_not_awaited()
        self.assertEqual(self.connect.await_count, 2)

    async def test_unroutable_dead_letter_repairs_only_once(self):
        first, second = self.delivery(), self.delivery()
        first.body = second.body = b"{}"
        self.queue.get.side_effect = [first, second]
        self.dead.publish.side_effect = Unroutable()
        with self.assertRaises(Unroutable):
            await self.worker.drain_queue()
        self.assertTrue(self.dead.publish.await_args.kwargs["mandatory"])
        self.assertEqual(self.connect.await_count, 2)
        self.assertIsNone(self.worker._broker)
        for msg in (first, second):
            self.assertIs(msg.process.return_value.__aexit__.await_args.args[0], Unroutable)
