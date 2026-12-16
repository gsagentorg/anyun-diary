# Vendored slotsyncjs (temporary)

Built from github.com/slot-sync/slotsync at commit 1bb4b15
(sdk/slotsyncjs), because the package is not yet published to npm
(the release workflow in PR #7 is still pending).

dist/ is the unmodified tsup ESM + declaration output. When the scoped
@slot-sync/slotsyncjs package is published, replace the root
package.json dependency (slotsyncjs: file:vendor/slotsyncjs) and remove
this directory.

Rebuild from a checkout of the upstream SDK:

    npm install && npx tsup
    cp dist/index.js dist/index.d.ts <anyun-diary>/vendor/slotsyncjs/dist/
