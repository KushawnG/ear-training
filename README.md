# Ear Training

Three browser tools for guitarists, sharing one pitch engine.

- **Relative Ear** — chord function. Two progressions, one chord swapped; work out which holds the chord being asked about, then sing into that chord and take it apart.
- **Melodic Ear** — scale degrees. Chords set the key, a short phrase plays over them, you sing it back and then name the degrees.
- **Nail the Pitch** — a plain pitch monitor on a scrolling piano roll, with the tuning reference yours to set.

All three ask for the microphone the first time you tap a sing button. Allow it
once and the browser remembers. Everything except singing works without it.

Singing needs the page to be the top-level document: a cross-origin iframe is
denied the microphone by the browser's permissions policy, whoever is doing the
embedding. So these are meant to be opened directly, not embedded.

## Layout

```
index.html          home page
relative-ear/       chord function training
melodic-ear/        scale degree training
nail-the-pitch/     pitch monitor
shared/sing.js      pitch detector + sing-back panel (McLeod / NSDF)
shared/settings.js  key, tempo, tolerance and drone level, shared by all tools
```

Static files, no build step. Progress is kept per browser in `localStorage`.
