//! 复用桌面的标签字段和格式选择，不链接桌面音频输出或 Node 绑定。
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

#[allow(dead_code)]
#[path = "../../native/audio-engine/src/metadata/editor.rs"]
mod editor;
#[path = "../../native/audio-engine/src/metadata/tag_fields.rs"]
mod tag_fields;

static WRITER: Mutex<()> = Mutex::new(());

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    album_artist: Option<String>,
    genre: Option<String>,
    year: Option<u32>,
    track_number: Option<u32>,
    disc_number: Option<u32>,
    lyrics: Option<String>,
    cover_path: Option<String>,
}

/// 只允许系统文件选择器或应用目录已授权的普通文件，符号链接不能越过授权。
fn checked_file(raw: &str, allowed: impl Fn(&Path) -> bool) -> Result<PathBuf> {
    let path = if raw.starts_with("file:") {
        url::Url::parse(raw)?
            .to_file_path()
            .map_err(|_| anyhow::anyhow!("无效文件地址"))?
    } else {
        PathBuf::from(raw)
    };
    ensure!(path.is_absolute() && !path.is_symlink(), "需要本地文件");
    let path = path
        .canonicalize()
        .context("找不到文件，请重新授权所在目录")?;
    ensure!(path.is_file() && allowed(&path), "文件未授权");
    Ok(path)
}

/// 用同目录随机副本写入，重新读取确认后才替换原文件。外部文件供应商拒绝写入时保留原件。
fn update(path: &Path, edit: Edit, allowed: impl Fn(&Path) -> bool) -> Result<editor::TrackTags> {
    let _lock = WRITER
        .lock()
        .map_err(|_| anyhow::anyhow!("标签编辑不可用"))?;
    let original = fs::metadata(path)?;
    ensure!(!original.permissions().readonly(), "只读文件");
    let cover = edit
        .cover_path
        .map(|raw| -> Result<_> {
            let file = checked_file(&raw, allowed)?;
            ensure!(
                fs::metadata(&file)?.len() <= 12 * 1024 * 1024,
                "封面大于 12 MB"
            );
            Ok(fs::read(file)?)
        })
        .transpose()?;
    ensure!(
        edit.lyrics.as_ref().map_or(0, String::len) <= 2 * 1024 * 1024,
        "歌词过长"
    );
    let request = editor::TagWriteRequest {
        path: path.to_string_lossy().into_owned(),
        title: edit.title,
        artist: edit.artist,
        album: edit.album,
        album_artist: edit.album_artist,
        genre: edit.genre,
        year: edit.year,
        track_number: edit.track_number,
        disc_number: edit.disc_number,
        lyrics: edit.lyrics,
        cover,
    };
    let parent = path.parent().context("找不到所在目录")?;
    let temp = tempfile::Builder::new()
        .prefix(".splayer-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .context("无法创建副本，请授权所在文件夹")?;
    fs::copy(path, temp.path()).context("复制文件失败")?;
    editor::apply_to_file(temp.path(), &request)?;
    let saved = editor::read_tags(temp.path().to_str().context("文件路径编码无效")?)?;
    ensure!(
        request.cover.is_none() || saved.has_cover,
        "该格式无法嵌入封面"
    );
    if let Some(lyrics) = &request.lyrics {
        ensure!(
            lyrics.is_empty() || saved.lyrics.is_some(),
            "该格式无法嵌入歌词"
        );
    }
    temp.as_file().sync_all()?;
    let current = fs::metadata(path)?;
    ensure!(
        original.len() == current.len() && original.modified()? == current.modified()?,
        "写入期间原文件已更新，请重试"
    );
    temp.persist(path).context("替换文件失败")?;
    Ok(saved)
}

/// 在后台读写标签，跨进程仅传递文本和封面路径。
#[tauri::command]
pub async fn mobile_audio_tags(
    app: tauri::AppHandle,
    path: String,
    edit: Option<Edit>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Value> {
        let scope = app.fs_scope();
        let mut roots = Vec::new();
        if let Ok(documents) = app.path().document_dir() {
            roots.extend(["Downloads", "Imported Music"].map(|name| documents.join(name)));
        }
        if let Ok(cache) = app.path().app_cache_dir() {
            roots.push(cache.join("tag-images"));
        }
        let roots: Vec<_> = roots
            .into_iter()
            .filter(|root| !root.is_symlink())
            .filter_map(|root| root.canonicalize().ok())
            .collect();
        let allow =
            |path: &Path| scope.is_allowed(path) || roots.iter().any(|root| path.starts_with(root));
        let file = checked_file(&path, allow)?;
        let ext = file
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        ensure!(
            matches!(
                ext.as_str(),
                "flac"
                    | "mp3"
                    | "m4a"
                    | "mp4"
                    | "aac"
                    | "alac"
                    | "wav"
                    | "ogg"
                    | "opus"
                    | "ape"
                    | "aif"
                    | "aiff"
            ),
            "不支持该音频格式"
        );
        let tags = match edit {
            Some(fields) => update(&file, fields, allow)?,
            None => editor::read_tags(file.to_str().context("文件路径编码无效")?)?,
        };
        Ok(json!({
            "title": tags.title, "artist": tags.artist, "album": tags.album,
            "albumArtist": tags.album_artist, "year": tags.year, "genre": tags.genre,
            "trackNumber": tags.track_number, "discNumber": tags.disc_number,
            "lyrics": tags.lyrics, "hasCover": tags.has_cover,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 生成约 10 毫秒的静音波形，覆盖本地和下载共用的原子更新路径。
    fn wav() -> Vec<u8> {
        let mut data = Vec::from(&b"RIFF"[..]);
        data.extend_from_slice(&196u32.to_le_bytes());
        data.extend_from_slice(b"WAVEfmt ");
        data.extend_from_slice(&16u32.to_le_bytes());
        data.extend_from_slice(&[1, 0, 1, 0]);
        data.extend_from_slice(&8000u32.to_le_bytes());
        data.extend_from_slice(&16000u32.to_le_bytes());
        data.extend_from_slice(&[2, 0, 16, 0]);
        data.extend_from_slice(b"data");
        data.extend_from_slice(&160u32.to_le_bytes());
        data.resize(204, 0);
        data
    }

    /// 限制封面访问，合法写入后校验全部标签并验证清空歌词不影响封面。
    #[test]
    fn commit_and_reopen_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("test.wav");
        let png = dir.path().join("cover.png");
        fs::write(&audio, wav()).unwrap();
        fs::write(
            &png,
            [
                137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0,
                1, 8, 4, 0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100,
                248, 15, 0, 1, 5, 1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96,
                130,
            ],
        )
        .unwrap();
        let file = checked_file(audio.to_str().unwrap(), |_| true).unwrap();
        let edit = || Edit {
            title: Some("样本".into()),
            artist: Some("测试".into()),
            album: Some("合集".into()),
            album_artist: Some("合辑歌手".into()),
            track_number: Some(7),
            disc_number: Some(2),
            year: Some(2026),
            genre: Some("音频".into()),
            lyrics: Some("[00:00] 本地歌词".into()),
            cover_path: Some(png.to_string_lossy().into_owned()),
        };
        assert!(update(&file, edit(), |_| false).is_err());
        assert_eq!(fs::read(&file).unwrap(), wav());
        update(&file, edit(), |path| path == png.canonicalize().unwrap()).unwrap();
        let tags = editor::read_tags(file.to_str().unwrap()).unwrap();
        assert_eq!(tags.title.as_deref(), Some("样本"));
        assert_eq!(tags.artist.as_deref(), Some("测试"));
        assert_eq!(tags.album.as_deref(), Some("合集"));
        assert_eq!(tags.album_artist.as_deref(), Some("合辑歌手"));
        assert_eq!(
            (tags.year, tags.track_number, tags.disc_number),
            (Some(2026), Some(7), Some(2))
        );
        assert_eq!(tags.lyrics.as_deref(), Some("[00:00] 本地歌词"));
        assert!(tags.has_cover);
        let cleared = update(
            &file,
            Edit {
                lyrics: Some("".into()),
                ..Edit::default()
            },
            |_| true,
        )
        .unwrap();
        assert!(cleared.lyrics.is_none());
        assert!(cleared.has_cover);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    /// 拒绝范围外的文件，失败时保留原始字节并移除临时副本。
    #[test]
    fn file_urls_use_grants_and_never_rewrite_invalid_audio() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文 #.mp3");
        fs::write(&path, b"invalid").unwrap();
        let url = url::Url::from_file_path(&path).unwrap();
        assert!(checked_file(url.as_str(), |_| false).is_err());
        let file = checked_file(url.as_str(), |_| true).unwrap();
        assert!(update(&file, Edit::default(), |_| true).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"invalid");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
