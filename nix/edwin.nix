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
  patchFlags = [ "-p1" "--fuzz=0" ];
  src = applyPatches {
    name = "edwin-workbench-source";
    inherit (upstream.edwind) src;
    inherit patchFlags;
    patches = [
      ./edwin-workbench.patch
      ./edwin-process-report.patch
    ];
  };
  # Selection notifications live in the browser; they do not change the
  # daemon protocol, installed source or build identity.
  webSrc = applyPatches {
    name = "edwin-workbench-web-source";
    inherit src patchFlags;
    patches = [ ./edwin-backlinks.patch ];
  };
  # The hash of the source actually installed, in both the wrapper and passthru (edwind R15.14).
  build = builtins.substring 11 32 (toString src);
in
{
  edwind = upstream.edwind.overrideAttrs (old: {
    inherit src;
    passthru = old.passthru // { inherit build; };
    installPhase =
      let
        original = "export EDWIND_BUILD=${upstream.edwind.build}";
        updated = lib.replaceStrings [ original ] [ "export EDWIND_BUILD=${build}" ] old.installPhase;
      in
      assert updated != old.installPhase;
      updated;
  });

  edwin-web = upstream.edwin-web.overrideAttrs (old: {
    buildCommand = old.buildCommand + ''
      ${nodejs}/bin/node ${edwin}/tools/strip.mts "$out/src" ${webSrc}/src/editor-prims.ts ${webSrc}/src/editor-core.ts
      # Use the same public mount identity for the console socket and its saved layouts.
      chmod u+w "$out/index.html"
      patch --fuzz=0 "$out/index.html" ${./edwin-console.patch}
      chmod 444 "$out/index.html"
    '';
  });
}
