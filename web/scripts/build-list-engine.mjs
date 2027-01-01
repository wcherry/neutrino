/**
 * Bundles what an open list does into `specs/lists/engine.js`, which the phone
 * apps run as it is (specs/lists/README.md).
 *
 *   node web/scripts/build-list-engine.mjs          write it
 *   node web/scripts/build-list-engine.mjs --check  fail if it is out of date
 */
import { phoneBundle } from './phoneBundle.mjs';

await phoneBundle({
    entry: 'apps/web/src/app/(apps)/lists/editor/phoneEngine.ts',
    name: 'NeutrinoLists',
    output: 'specs/lists/engine.js',
    source: 'web/apps/web/src/app/(apps)/lists/editor/phoneSession.ts',
    script: 'build-list-engine.mjs',
    stubs: {
        // The app has the file's key. It gets and gives base64.
        '@neutrino/e2e-crypto': `
            const bytes = (text) => { const s = atob(text), out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
            const text = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); };
            export const encryptFile = (plain) => bytes(NeutrinoHost.seal(text(plain)));
            export const decryptFile = (sealed) => { const plain = NeutrinoHost.open(text(sealed)); if (!plain) throw new Error('not sealed with this key'); return bytes(plain); };`,
        '@neutrino/api-core': 'export const openSocket = () => { throw new Error("the app opens sockets"); };',
    },
    before: `
var __B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
if (typeof btoa === 'undefined') globalThis.btoa = function (s) {
    var out = [];
    for (var i = 0; i < s.length; i += 3) {
        var n = (s.charCodeAt(i) << 16) | ((s.charCodeAt(i + 1) || 0) << 8) | (s.charCodeAt(i + 2) || 0);
        out.push(__B64[n >> 18] + __B64[(n >> 12) & 63] + (i + 1 < s.length ? __B64[(n >> 6) & 63] : '=') + (i + 2 < s.length ? __B64[n & 63] : '='));
    }
    return out.join('');
};
if (typeof atob === 'undefined') globalThis.atob = function (s) {
    var out = [], bits = 0, n = 0;
    for (var i = 0; i < s.length; i++) {
        var v = __B64.indexOf(s.charAt(i));
        if (v < 0) continue;
        n = ((n << 6) | v) & 0xffffff; bits += 6;
        if (bits >= 8) { bits -= 8; out.push(String.fromCharCode((n >> bits) & 255)); }
    }
    return out.join('');
};
if (typeof crypto === 'undefined') globalThis.crypto = {
    getRandomValues: function (array) {
        var s = atob(NeutrinoHost.random(array.byteLength)), bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
        return array;
    },
    randomUUID: function () {
        var b = crypto.getRandomValues(new Uint8Array(16)), hex = '';
        b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
        for (var i = 0; i < 16; i++) hex += (b[i] + 256).toString(16).slice(1) + (i === 3 || i === 5 || i === 7 || i === 9 ? '-' : '');
        return hex;
    },
};
`,
});
