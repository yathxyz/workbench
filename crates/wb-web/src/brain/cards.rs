//! Flashcards, their decks and their reviews, from the second brain's helper `cards`. It takes the
//! same key and holds none.

use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{RawQuery, State};
use axum::http::{Method, StatusCode};
use axum::routing::get;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::time::timeout;

use super::{Error, address, configured, fields};
use crate::AppState;
use crate::http::Body;

/// The helper reads every card, or every review, for each answer. The page gives up after a minute.
const WAIT: Duration = Duration::from_secs(55);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/cards", get(cards))
        .route("/decks", get(decks))
        .route("/reviews", get(reviews).post(review))
        .route("/brain/due", get(due))
}

async fn ask<T: DeserializeOwned>(
    app: &AppState,
    path: &str,
    query: Option<&str>,
    body: Option<Map<String, Value>>,
) -> Result<T, Error> {
    let brain = configured(app)?;
    let mut url = address(brain.cards.as_ref().ok_or(Error::NoCards)?, &[path], &[]);
    url.set_query(query);
    let request = match body {
        None => brain.request(Method::GET, url)?,
        Some(body) => brain.request(Method::POST, url)?.json(&body),
    };
    match brain.send(&brain.token_file, request.timeout(WAIT)).await {
        // It names what is not there, such as the card of a review.
        Err(Error::NotFound(said)) if said.is_empty() => Err(Error::Unavailable),
        Err(Error::NotFound(said)) => Err(Error::Refused(StatusCode::NOT_FOUND, said, None)),
        answer => answer,
    }
}

/// All of them.
async fn cards(State(app): State<AppState>) -> Result<Json<Value>, Error> {
    #[derive(Deserialize)]
    struct Page {
        cards: Vec<Value>,
        next_cursor: Option<String>,
    }
    let all = async {
        let (mut cards, mut after) = (Vec::new(), String::new());
        loop {
            let query = format!("limit=1000&after={after}");
            let page: Page = ask(&app, "cards", Some(&query), None).await?;
            cards.extend(page.cards);
            match page.next_cursor {
                None => return Ok(Json(json!({ "cards": cards }))),
                Some(next) if next > after => after = next,
                Some(_) => return Err(Error::Unavailable),
            }
        }
    };
    timeout(WAIT, all).await.unwrap_or(Err(Error::Unavailable))
}

async fn decks(State(app): State<AppState>) -> Result<Json<Value>, Error> {
    ask(&app, "decks", None, None).await.map(Json)
}

/// One part of them in the order they were received, after a cursor.
async fn reviews(
    State(app): State<AppState>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, Error> {
    ask(&app, "reviews", query.as_deref(), None).await.map(Json)
}

/// `{reviews}`: a refusal names the one it is about as `review N: …`.
async fn review(State(app): State<AppState>, Body(body): Body) -> Result<Json<Value>, Error> {
    ask(&app, "reviews", None, Some(fields(&body)?))
        .await
        .map(Json)
}

async fn due(State(app): State<AppState>, RawQuery(query): RawQuery) -> Result<Json<Value>, Error> {
    ask(&app, "due", query.as_deref(), None).await.map(Json)
}
