# Room field assets

Loaded after first paint by `src/components/theme/RoomField.tsx` (ThemeISA HALO-25).

- `astronomy.browser.min.js`: astronomy-engine 2.1.19 by Don Cross, MIT, the npm package's browser build with one change: one unused export is renamed `HeliocentricState` (its licence is the file's header). It gives the Moon's rotation and the positions of Earth and Sun.
- `earth.json`: Natural Earth 1:110m land polygons, coastlines and populated places of 250,000 or more (public domain).
- `src/lib/room-field/stars-data.ts` (bundled with the code, not here): the 1,630 stars of magnitude 5.0 or brighter from the Yale Bright Star Catalog, 5th revised edition (Hoffleit and Warren 1991, public domain), with the IAU proper names of the brightest.
