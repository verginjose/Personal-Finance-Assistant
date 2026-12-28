//! RabbitMQ connection recovery and confirmed, durable OCR job publishing.

use super::Storage;
use crate::{Error, Result, env, required};
use axum::http::StatusCode;
use lapin::{
    BasicProperties, Channel, Connection, ConnectionProperties, ExchangeKind,
    options::{
        BasicPublishOptions, ConfirmSelectOptions, ExchangeDeclareOptions, QueueBindOptions,
        QueueDeclareOptions,
    },
    types::FieldTable,
};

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
        // Use the service's Tokio runtime for AMQP socket readiness.
        let properties = ConnectionProperties::default()
            .with_executor(tokio_executor_trait::Tokio::current())
            .with_reactor(tokio_reactor_trait::Tokio);
        let connection = Connection::connect(url.as_str(), properties)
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
                    .with_content_type("application/json".into())
                    .with_delivery_mode(2),
            )
            .await
            .map_err(Error::internal)?
            .await
            .map_err(Error::internal)?;
        confirmed_publish(confirmation)
    }
}
