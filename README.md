# IPFS site QA

Check that a published site is reachable in Chrome through the IPFS service-worker gateway and that its HTML and images match the build.

Requires Node.js 22 or later and an installed Google Chrome. From this checkout, run:

```sh
npm ci
npm run qa
```

By default, the runner reads the build from `../weisser-zwerg-dev-indie-web-sources/site/dist/` and the IPNS name from `references.ipns.value` in the sibling site's `identity.yaml`. It checks the HTTPS origin formed by adding `.ipns.inbrowser.link` to that name. Use the `dist/` from the release you published.

Use `--site` to select another checkout with the same layout. For any static build, supply its directory and the root gateway URL explicitly. Repeat `--url` to check more than one origin, for example an immutable CID and an IPNS name pointing to the same release.

```sh
npm run qa -- --dist /path/to/dist --url 'https://YOUR_CID.ipfs.inbrowser.link/'
```

The runner opens a deep page and follows an internal link from the homepage in a fresh browser context. It checks that local stylesheets load and compares HTML and image responses with their build files using SHA-256. The image check covers common raster formats, SVGs, and ICO files. A failed check prints the affected URL and returns a nonzero exit code. All requests are read-only.
