{ edwin, system }:
let
  upstream = edwin.packages.${system};
in
{
  # Use Edwin's source, wrapper and R15.14 build identity as shipped.
  inherit (upstream) edwind;

  edwin-web = upstream.edwin-web.override { consoleMount.pageDir = "edwin/"; };
}
