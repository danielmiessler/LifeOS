---
name: gv
description: Get video — download the video from a URL (X post, YouTube, or any yt-dlp-supported page) into ~/Downloads as a playable MP4 named after the poster and post id. Bare "gv <url>" means the same thing.
argument-hint: "<url> [more urls]"
version: 1.0.0.1
---

# gv — Get video

`/gv <url>` (or `gv <url>`) downloads the video to the user's Downloads folder.

Done means:

- The file is in `~/Downloads/` as an `.mp4`, best video plus best audio merged, named `<uploader_id>-<post id>.mp4`. For X, the post id is the status number in the URL; yt-dlp's own `%(id)s` is the media id, so rename to the status id (or use `%(display_id)s`).
- Every frame decodes (`ffmpeg -v error -i <file> -f null -` is clean) and ffprobe shows the expected streams and duration.
- Report the full path, duration, resolution, and whether it has audio.

The file is someone else's published video, saved as-is: no re-encode, no loudness change.

Pass the URL as a literal process argument after `--`. In Bash, assign it to `url` as a single-quoted string, encoding any literal single quote as `'\''`.

```bash
url='https://example.com/video'
yt-dlp -f "bv*+ba/b" --merge-output-format mp4 --newline -q --progress \
  -o "$HOME/Downloads/%(uploader_id)s-%(display_id)s.%(ext)s" -- "$url"
```

`-q` keeps the fragment progress spam out of the transcript. For several URLs, pass each as a separate literal argument after `--`.
