# The web root: the bundled classic app.js, the other entry points stripped by tools/strip.mts, the vendored xterm bundle,
# pdf.js under vendor/pdfjs/, and the fonts, converted to woff2 from nixpkgs at build time with a generated
# fonts/fonts.css. Text files get a gzip sibling. The pinned Edwin runtime under vendor/edwin/ runs board
# commands when editing is unavailable; editing hosts serve their daemon-matched runtime at /edwin/.
{
  lib,
  runCommand,
  fetchurl,
  nodejs,
  vendor,
  edwin-web,
  edwinLicense,
  nerd-fonts,
  noto-fonts,
  woff2,
}:
let
  web = lib.fileset.toSource {
    root = ../web;
    fileset = lib.fileset.difference ../web (lib.fileset.maybeMissing ../web/vendor);
  };
  # npm installs this native program at esbuild/bin/esbuild on the flake's x86_64-linux.
  # Fetch only that platform, using exactly the artifact and integrity hash from the checkout lock.
  esbuildBin = (lib.importJSON ../tools/package-lock.json).packages."node_modules/@esbuild/linux-x64";
  esbuildTarball = fetchurl {
    url = esbuildBin.resolved;
    hash = esbuildBin.integrity;
  };
  # pdf.js for the pdf card (F-A40), which loads it only when a card mounts. Pinned here rather than in tools/'s
  # npm lock, where the package's optional @napi-rs/canvas binaries would come along for nothing. Keep it current:
  # it parses untrusted files in the page's origin (CVE-2024-4367 was a font that ran script).
  # The legacy build: the modern one needs Map.prototype.getOrInsertComputed, which browsers from 2025 lack.
  pdfjs = fetchurl {
    url = "https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.4.299.tgz";
    hash = "sha512-AVl138zALtfaAPvADulE0PZThbYzCBS79nL4pOSL/6Sm/4AH5A21BD9VHt97OlCuzJuCpmeZtAtkinisF4Vb1g==";
  };
  mono = "${nerd-fonts.jetbrains-mono}/share/fonts/truetype/NerdFonts/JetBrainsMono";
  noto = "${noto-fonts}/share/fonts/noto";
in
runCommand "workbench-web" {
  nativeBuildInputs = [ nodejs woff2 ];
  WB_EDWIN_WEB_ROOT = edwin-web;
} ''
  mkdir -p node_modules/esbuild
  tar xzf ${esbuildTarball} -C node_modules/esbuild --strip-components=1 package/bin/esbuild
  cp ${../tools/strip.mts} strip.mts
  node strip.mts --web ${web} $out
  chmod -R u+w $out
  install -Dm444 -t $out/vendor ${vendor}/vendor.js ${vendor}/xterm.css
  install -Dm444 ${edwinLicense} $out/vendor/edwin/LICENSE.txt
  mkdir pdfjs && tar xzf ${pdfjs} -C pdfjs
  # Backport mozilla/pdf.js@ce93690a0 to the pinned legacy bundle. A fast HTTP error can
  # reject headersReady before the worker asks for it. Observe that promise immediately;
  # the worker still receives the rejection and the PDF card displays the load error.
  substituteInPlace pdfjs/package/legacy/build/pdf.min.mjs \
    --replace-fail 'constructor(t){this._stream=t}_callOnProgress()' \
                   'constructor(t){this._stream=t;this._headersCapability.promise.catch(()=>{})}_callOnProgress()'
  install -Dm444 -t $out/vendor/pdfjs pdfjs/package/legacy/build/pdf.min.mjs pdfjs/package/legacy/build/pdf.worker.min.mjs pdfjs/package/LICENSE
  cp -r pdfjs/package/cmaps $out/vendor/pdfjs/cmaps   # Adobe CMaps for CJK fonts that name one (getDocument's cMapUrl)
  mkdir fonts
  cp ${mono}/JetBrainsMonoNerdFontMono-{Regular,Bold}.ttf ${noto}/NotoSans{,-Italic}.ttf fonts/
  chmod u+w fonts/*
  for f in fonts/*.ttf; do woff2_compress "$f"; done
  install -Dm444 -t $out/fonts fonts/*.woff2

  # Noto Sans is a variable font: one file per style covers every weight.
  cat > $out/fonts/fonts.css <<'EOF'
  @font-face {
    font-family: "JetBrainsMono Nerd Font Mono";
    src: url("JetBrainsMonoNerdFontMono-Regular.woff2") format("woff2");
    font-weight: 400;
    font-style: normal;
    font-display: swap;
  }
  @font-face {
    font-family: "JetBrainsMono Nerd Font Mono";
    src: url("JetBrainsMonoNerdFontMono-Bold.woff2") format("woff2");
    font-weight: 700;
    font-style: normal;
    font-display: swap;
  }
  @font-face {
    font-family: "Noto Sans";
    src: url("NotoSans.woff2") format("woff2");
    font-weight: 100 900;
    font-style: normal;
    font-display: swap;
  }
  @font-face {
    font-family: "Noto Sans";
    src: url("NotoSans-Italic.woff2") format("woff2");
    font-weight: 100 900;
    font-style: italic;
    font-display: swap;
  }
  EOF
  chmod 444 $out/fonts/fonts.css

  # The name of this build, a hash of its files. app.js holds its own, and wb-web reads build.txt to tell an open page
  # which one it serves (F-A67).
  chmod -R u+w $out
  build=$(cd $out && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-32)
  substituteInPlace $out/app.js --replace-fail @WB_WEB_BUILD@ "$build"
  echo "$build" > $out/build.txt

  # Each text file over 1 KiB also as <file>.gz, which wb-web sends to clients that accept gzip (3.3 of 4.6 MB
  # saved). Fonts, images and the binary CMaps are compressed already.
  find $out -type f -size +1k \( -name '*.html' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' -o -name '*.json' \
    -o -name '*.map' -o -name '*.svg' -o -name '*.scm' -o -name '*.txt' -o -name 'LICENSE' -o -name '*.md' -o -name '*.wasm' \) \
    -exec gzip -9 -n -k {} +
''
