# Vendored browser dependencies

`chess.js` is generated from the npm package **chess.js 1.4.0** and bundled as a
classic script so the extension does not need a module loader or a network
connection. Its BSD-2-Clause license is in `chess.LICENSE.txt`.

After changing the pinned version in `package.json`, run:

```sh
npm install
npm run build:vendor
```

The generated file is committed so loading the unpacked extension does not
require an npm install or a build step.
