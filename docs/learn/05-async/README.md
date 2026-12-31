# Asynchronous work

[All sections](../README.md) · [Previous](../04-data/README.md) · [Next](../06-operations/README.md)

Command records ledger changes and outbox work together in PostgreSQL. A worker processes deferred effects such as linked group entries. OCR has a separate delivery path.

```mermaid
sequenceDiagram
    Client->>Command: Upload bill through edge
    Command->>R2: Save private file
    Command->>CloudAMQP: Publish ocr.job with inline file
    Command->>Modal: Request wake
    Command-->>Client: 202 Accepted with receiptId
    Modal->>CloudAMQP: Consume ocr-jobs
    Modal->>CloudAMQP: Publish ocr.result
    Command->>CloudAMQP: Consume ocr-results
    Command-->>Client: SSE notification
```

The [upload handler](../../../command-service/rust/storage/upload.rs) includes `fileBase64` in hosted OCR jobs. The [Modal worker](../../../ocr-service/modal_app.py) decodes that payload and drains the queue. The [Command broker](../../../command-service/rust/storage/broker.rs) consumes results.

A 202 confirms acceptance. For delayed completion, check job backlog, Modal wake errors, result backlog and the SSE connection in that order. Keep receipt contents and tokens out of troubleshooting reports.

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Acknowledgements, retries and dead letters](acks-retries-dlx.md)
- [GPU OCR (earlier worker)](gpu-ocr.md)
- [Notification inbox](notification-inbox.md)
- [Outbox](outbox.md)
- [RabbitMQ routing](rabbitmq-routing.md)
- [Receipt storage](receipt-storage.md)
- [Recurring jobs](recurring-jobs.md)
- [SSE and reconnect](sse-and-reconnect.md)
