# The Workbench-only Scheme entry points report a condition in the unhosted runtimes we package.
# Deployments can still serve an independently packaged, daemon-matched /edwin/ unchanged.
{
  lib,
  applyPatches,
  nodejs,
  edwin,
  system,
}:
let
  upstream = edwin.packages.${system};
  src = applyPatches {
    name = "edwin-workbench-source";
    inherit (upstream.edwind) src;
    patches = [
      ./edwin-workbench.patch
      ./edwin-process-report.patch
    ];
  };
  # Selection notifications live in the browser; they do not change the
  # daemon protocol, installed source or build identity.
  webSrc = applyPatches {
    name = "edwin-workbench-web-source";
    inherit src;
    patches = [ ./edwin-backlinks.patch ];
  };
  # The hash of the source actually installed, in both the wrapper and passthru (edwind R15.14).
  build = builtins.substring 11 32 (toString src);
in
{
  edwind = upstream.edwind.overrideAttrs (old: {
    inherit src;
    passthru = old.passthru // { inherit build; };
    installPhase = lib.replaceStrings [ upstream.edwind.build ] [ build ] old.installPhase;
  });

  edwin-web = upstream.edwin-web.overrideAttrs (old: {
    buildCommand = old.buildCommand + ''
      ${nodejs}/bin/node ${edwin}/tools/strip.mts "$out/src" ${webSrc}/src/editor-prims.ts ${webSrc}/src/editor-core.ts
      # The standalone console sits one directory below the Workbench mount. Keep
      # daemon-specific pending edits and CID scoped to that mount, not the origin.
      chmod u+w "$out/index.html"
      substituteInPlace "$out/index.html" \
        --replace-fail "const transport = () => new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/edit');" \
          "const transport = () => new WebSocket(new URL('../edit', location.href));" \
        --replace-fail 'const session = {' \
          "const boardPath = new URL('..', location.href).pathname; const sessionKey = k => boardPath === '/' ? k : k + ':' + boardPath; const session = {" \
        --replace-fail 'sessionStorage.getItem(k)' 'sessionStorage.getItem(sessionKey(k))' \
        --replace-fail 'sessionStorage.setItem(k, v)' 'sessionStorage.setItem(sessionKey(k), v)' \
        --replace-fail "sessionStorage.removeItem('wb-edwin-console-pending')" \
          "sessionStorage.removeItem(sessionKey('wb-edwin-console-pending'))"
      chmod 444 "$out/index.html"
    '';
  });
}
