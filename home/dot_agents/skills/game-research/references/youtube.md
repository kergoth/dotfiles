# YouTube Port Comparisons

## Battle of the Ports

This series is especially useful for arcade games adapted for consoles and
home computers. Look for an episode on the exact game and check which versions
it covers. Use the comparison to identify differences rather than assuming
the arcade original is always the best choice.

Start with the transcript when extracting per-port findings. Direct video
analysis is fine for a quick gist, but a summary can lose details or attach
them to the wrong version. To fetch English captions without the video, run
this in task scratch space with `URL` set to the episode link:

```bash
yt-dlp --ignore-config --ignore-no-formats-error --skip-download \
    --write-subs --write-auto-subs --sub-langs 'en,en-orig' --sub-format vtt \
    -o '%(id)s.%(ext)s' "$URL"
```

Prefer a manually supplied track when available. Check the actual tracks
rather than assuming a language suffix guarantees accuracy. Run
`~/bin/vtt2md FILE.vtt` to scan timestamped paragraphs and keep the original
VTT for precise cue times. Verify consequential names, dates, and numbers
before citing them.

Inspect gameplay frames at the relevant timestamps for on-screen labels,
visual differences, or details the narration doesn't describe. Use a clip
rather than a still for motion or sound. Cite the episode and timestamp for
specific findings, and distinguish what the footage shows from what the
narrator prefers.
