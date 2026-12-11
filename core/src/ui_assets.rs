use axum::{
    extract::Path,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};

include!(concat!(env!("OUT_DIR"), "/ui_assets.rs"));

pub async fn asset(Path((version, path)): Path<(String, String)>) -> Response {
    if version != VERSION {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(index) = ASSETS.binary_search_by_key(&path.as_str(), |(name, _)| *name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let content_type = match path.rsplit_once('.').map(|(_, extension)| extension) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        ASSETS[index].1,
    )
        .into_response()
}

#[cfg(test)]
#[tokio::test]
async fn index_and_dependencies_share_an_immutable_version() {
    let index = crate::index().await.into_response();
    assert_eq!(index.headers()[header::CACHE_CONTROL], "no-cache");
    let bytes = axum::body::to_bytes(index.into_body(), 100_000)
        .await
        .unwrap();
    let html = std::str::from_utf8(&bytes).unwrap();
    for path in ["css/main.css", "js/main.js"] {
        assert!(html.contains(&format!("/build/{VERSION}/{path}")));
    }
    for path in [
        "css/main.css",
        "js/main.js",
        "js/core/store.js",
        "data/command-timeouts.json",
    ] {
        let response = asset(Path((VERSION.into(), path.into()))).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response.headers()[header::CACHE_CONTROL]
                .to_str()
                .unwrap()
                .contains("immutable")
        );
    }
    let old = asset(Path(("old".into(), "js/main.js".into()))).await;
    assert_eq!(old.status(), StatusCode::NOT_FOUND);
}
