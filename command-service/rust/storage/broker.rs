//! RabbitMQ connection recovery and confirmed, durable OCR job publishing.

use super::Storage;
use crate::{App, Error, Result, env, required};
use axum::http::StatusCode;
use futures_util::StreamExt;
use lapin::{
    BasicProperties, Channel, Connection, ConnectionProperties, ExchangeKind,
    options::{
        BasicAckOptions, BasicConsumeOptions, BasicPublishOptions, ConfirmSelectOptions,
        ExchangeDeclareOptions, QueueBindOptions, QueueDeclareOptions,
    },
    types::{AMQPValue, FieldTable},
};
use std::time::Duration;

pub fn confirmed_publish(confirmation: lapin::publisher_confirm::Confirmation) -> Result<()> {
    match confirmation {
        lapin::publisher_confirm::Confirmation::Ack(None) => Ok(()),
        lapin::publisher_confirm::Confirmation::Nack(_) => Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "The receipt reader is busy. Please try again in 15 seconds.".into(),
        )),
        _ => Err(Error::internal("OCR job was not routed and confirmed")),
    }
}

pub(super) fn ocr_disabled() -> Error {
    Error(StatusCode::SERVICE_UNAVAILABLE, "OCR is disabled".into())
}

impl Storage {
    // Complete the AMQP close handshake while Tokio can still drive socket I/O.
    pub(crate) async fn close_rabbit(&self) {
        let close = async {
            let Some(connection) = &self.rabbit else {
                return;
            };
            let rabbit = connection.lock().await;
            if rabbit.0.status().connected()
                && let Err(error) = rabbit.0.close(200, "Service shutdown").await
            {
                tracing::warn!(%error, "RabbitMQ shutdown failed");
            }
        };
        if tokio::time::timeout(std::time::Duration::from_secs(3), close)
            .await
            .is_err()
        {
            tracing::warn!("RabbitMQ shutdown timed out");
        }
    }

    pub(super) async fn connect_rabbit() -> Result<(Connection, Channel)> {
        let configured_url = env("RABBITMQ_URL", "");
        let url_str = if !configured_url.trim().is_empty() {
            configured_url.trim().to_string()
        } else {
            let mut url = url::Url::parse(&format!(
                "amqp://{}:{}/%2f",
                env("RABBITMQ_HOST", "rabbitmq"),
                env("RABBITMQ_PORT", "5672")
            ))
            .map_err(Error::internal)?;
            url.set_username(&required("RABBITMQ_USER"))
                .map_err(|_| Error::internal("Invalid RabbitMQ user"))?;
            url.set_password(Some(&required("RABBITMQ_PASSWORD")))
                .map_err(|_| Error::internal("Invalid RabbitMQ password"))?;
            url.into()
        };
        // Use the service's Tokio runtime for AMQP socket readiness.
        let properties = ConnectionProperties::default()
            .with_executor(tokio_executor_trait::Tokio::current())
            .with_reactor(tokio_reactor_trait::Tokio);
        let connection = Connection::connect(&url_str, properties)
            .await
            .map_err(Error::internal)?;
        let channel = connection.create_channel().await.map_err(Error::internal)?;
        channel
            .exchange_declare(
                "finance-events",
                ExchangeKind::Topic,
                ExchangeDeclareOptions {
                    durable: true,
                    ..Default::default()
                },
                FieldTable::default(),
            )
            .await
            .map_err(Error::internal)?;
        channel
            .exchange_declare(
                "finance-events-dlx",
                ExchangeKind::Direct,
                ExchangeDeclareOptions {
                    durable: true,
                    ..Default::default()
                },
                FieldTable::default(),
            )
            .await
            .map_err(Error::internal)?;
        for (queue, exchange, key) in [
            ("ocr-jobs", "finance-events", "ocr.job"),
            ("ocr-results", "finance-events", "ocr.result"),
            ("ocr-jobs-dead", "finance-events-dlx", "ocr.job.dead"),
        ] {
            channel
                .queue_declare(
                    queue,
                    QueueDeclareOptions {
                        durable: true,
                        ..Default::default()
                    },
                    FieldTable::default(),
                )
                .await
                .map_err(Error::internal)?;
            channel
                .queue_bind(
                    queue,
                    exchange,
                    key,
                    QueueBindOptions::default(),
                    FieldTable::default(),
                )
                .await
                .map_err(Error::internal)?;
        }
        channel
            .confirm_select(ConfirmSelectOptions::default())
            .await
            .map_err(Error::internal)?;
        Ok((connection, channel))
    }
    pub(super) async fn rabbit_channel(&self) -> Result<Channel> {
        let connection = self.rabbit.as_ref().ok_or_else(ocr_disabled)?;
        let mut rabbit = connection.lock().await;
        if !rabbit.0.status().connected() || !rabbit.1.status().connected() {
            *rabbit = Self::connect_rabbit().await?;
        }
        Ok(rabbit.1.clone())
    }
    pub(super) async fn publish(&self, event: serde_json::Value) -> Result<()> {
        let channel = self.rabbit_channel().await?;
        let bytes = serde_json::to_vec(&event).map_err(Error::internal)?;
        let receipt_id = event["receiptId"].as_str().unwrap_or("unknown");
        let published_at_ms = chrono::Utc::now().timestamp_millis();
        let mut headers = FieldTable::default();
        headers.insert(
            "x-published-at-ms".into(),
            AMQPValue::LongLongInt(published_at_ms),
        );
        let confirmation = channel
            .basic_publish(
                "finance-events",
                "ocr.job",
                BasicPublishOptions {
                    mandatory: true,
                    ..Default::default()
                },
                &bytes,
                BasicProperties::default()
                    .with_headers(headers)
                    .with_content_type("application/json".into())
                    .with_delivery_mode(2),
            )
            .await
            .map_err(Error::internal)?
            .await
            .map_err(Error::internal)?;
        confirmed_publish(confirmation)?;
        tracing::info!(receipt_id, published_at_ms, "OCR job publish confirmed");
        Ok(())
    }

    pub(super) fn wake_modal(&self) {
        let Some(url) = self.ocr_modal_wake_url.clone() else {
            return;
        };
        let client = self.client.clone();
        let token = self.internal_token.clone();
        tokio::spawn(async move {
            let mut req = client.post(&url).timeout(Duration::from_secs(10));
            if !token.is_empty() {
                req = req.header("x-internal-token", token);
            }
            match req.send().await {
                Ok(res) if res.status().is_success() => {}
                Ok(res) => {
                    tracing::warn!(status = %res.status(), "Modal OCR wake returned non-2xx")
                }
                Err(err) => tracing::warn!(error = %err, "Modal OCR wake request failed"),
            }
        });
    }
}

pub(crate) fn spawn_ocr_results_consumer(app: App) {
    if app.storage.rabbit.is_none() || app.storage.ocr_modal_wake_url.is_none() {
        return;
    }
    tokio::spawn(async move {
        loop {
            match Storage::connect_rabbit().await {
                Ok((_conn, channel)) => {
                    match channel
                        .basic_consume(
                            "ocr-results",
                            "pfa-command-ocr-results",
                            BasicConsumeOptions::default(),
                            FieldTable::default(),
                        )
                        .await
                    {
                        Ok(mut consumer) => {
                            tracing::info!("consuming OCR results from RabbitMQ queue ocr-results");
                            while let Some(item) = consumer.next().await {
                                match item {
                                    Ok(delivery) => {
                                        match serde_json::from_slice::<serde_json::Value>(
                                            &delivery.data,
                                        ) {
                                            Ok(mut body) => {
                                                let batch = body["isBatch"]
                                                    .as_bool()
                                                    .unwrap_or_else(|| {
                                                        body["isBatch"]
                                                            .as_str()
                                                            .map(|s| s.eq_ignore_ascii_case("true"))
                                                            .unwrap_or(false)
                                                    });
                                                if let Err(err) =
                                                    crate::notifications::deliver_ocr_result(
                                                        &app, &mut body, batch,
                                                    )
                                                    .await
                                                {
                                                    tracing::warn!(error = ?err, "failed to deliver ocr-results message");
                                                }
                                            }
                                            Err(err) => {
                                                tracing::warn!(error = %err, "invalid JSON on ocr-results queue");
                                            }
                                        }
                                        if let Err(err) =
                                            delivery.ack(BasicAckOptions::default()).await
                                        {
                                            tracing::warn!(error = %err, "failed to ack ocr-results delivery");
                                        }
                                    }
                                    Err(err) => {
                                        tracing::warn!(error = %err, "ocr-results consumer error");
                                        break;
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "failed to start ocr-results consumer");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = ?err, "failed to connect RabbitMQ for ocr-results");
                }
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
}
