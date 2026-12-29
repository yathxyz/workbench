//! Flashcards, their decks and their reviews, from second-brain's helper `cards`. It takes the
//! same key and holds none.

use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{RawQuery, State};
use axum::http::{Method, StatusCode};
use axum::routing::get;
use reqwest::Url;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::time::timeout;

use super::{Error, Query, address, configured, fields};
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

fn at(app: &AppState, path: &str, query: Query) -> Result<Url, Error> {
    let cards = configured(app)?.cards.as_ref().ok_or(Error::NoCards)?;
    Ok(address(cards, &[path], query))
}

async fn ask<T: DeserializeOwned>(
    app: &AppState,
    url: Url,
    body: Option<Map<String, Value>>,
) -> Result<T, Error> {
    let brain = configured(app)?;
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

async fn pass(app: &AppState, path: &str, query: Option<String>) -> Result<Json<Value>, Error> {
    let mut url = at(app, path, &[])?;
    url.set_query(query.as_deref());
    ask(app, url, None).await.map(Json)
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
            let url = at(&app, "cards", &[("limit", "1000"), ("after", &after)])?;
            let page: Page = ask(&app, url, None).await?;
            cards.extend(page.cards);
            match page.next_cursor {
                None => return Ok(Json(json!({ "cards": cards }))),
                Some(next) if next > after => after = next,
                Some(_) => {
                    configured(&app)?.note("GET cards".into(), Some(StatusCode::OK), true);
                    return Err(Error::Unavailable);
                }
            }
        }
    };
    timeout(WAIT, all).await.unwrap_or_else(|_| {
        configured(&app)?.note("GET cards".into(), None, true);
        Err(Error::Unavailable)
    })
}

async fn decks(State(app): State<AppState>) -> Result<Json<Value>, Error> {
    ask(&app, at(&app, "decks", &[])?, None).await.map(Json)
}

/// One part of them in the order they were received, after a cursor.
async fn reviews(
    State(app): State<AppState>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, Error> {
    pass(&app, "reviews", query).await
}

/// `{reviews}`: a refusal names the one it is about as `review N: …`.
async fn review(State(app): State<AppState>, Body(body): Body) -> Result<Json<Value>, Error> {
    let body = fields(&body)?;
    ask(&app, at(&app, "reviews", &[])?, Some(body))
        .await
        .map(Json)
}

async fn due(State(app): State<AppState>, RawQuery(query): RawQuery) -> Result<Json<Value>, Error> {
    pass(&app, "due", query).await
}
