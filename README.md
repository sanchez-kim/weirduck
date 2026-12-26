# WEIRDUCK, the debugging duck

A product page for a rubber duck that does not answer. You scroll, and a camera moves around a real-time 3D duck. You can squeeze it, open it, press its squeaker and push it under water.

The duck is not for sale. Any duck works.

Live page: https://sanchez-kim.github.io/weirduck/

## Try it on a desktop

Use a recent desktop browser with WebGL 2. Turn the sound on. Phones are not tuned, and the final version was not tested on one.

## Run it locally

There is no build step. The page needs a web server, because browsers do not load modules from `file://`.

```
git clone https://github.com/sanchez-kim/weirduck.git
cd weirduck
python3 -m http.server 8000
```

Then open http://localhost:8000/

## How it works

- The light on the duck was computed once in Blender and saved as an image that wraps around the duck. The page adds the reflections live.
- Outside the bath the duck does not turn. The camera moves around it, so the saved light stays correct.
- In the bath the duck can turn. The page has 12 saved light images, one for every 30 degrees, and blends the two nearest ones.
- The water is a small wave simulation on the graphics card. Its waves bend the light and the reflection of the duck.
- A squeeze moves the surface of the duck under your pointer, and a spring brings it back.
- The falling ducks at the end are a recorded physics simulation of 200 ducks. The page only plays it back. These small ducks are lit live.
- All sounds are generated in the browser with Web Audio. There are no sound files.
- There is no AI inside. The page runs no model and sends no requests to other hosts.

The page is plain JavaScript modules. Start with `scroll.js`.

## Credits and licences

- Code: MIT, see [LICENSE](LICENSE).
- Duck model, textures, light images, studio light and recorded fall: made for this page. The MIT licence covers the code, not these files.
- [three.js](https://threejs.org/) r187: MIT, see [vendor/three/LICENSE](vendor/three/LICENSE).
- [Draco](https://github.com/google/draco) decoder, shipped with three.js: Apache License 2.0, see [its licence](vendor/three/examples/jsm/libs/draco/LICENSE).
- [Archivo](https://github.com/Omnibus-Type/Archivo) font: SIL Open Font License 1.1, see [fonts/archivo/OFL.txt](fonts/archivo/OFL.txt).
- IBM Plex Mono font: SIL Open Font License 1.1, see [fonts/ibm-plex-mono/OFL.txt](fonts/ibm-plex-mono/OFL.txt).
