// Tells the test code which module is the Worker, so `exports.default` is typed.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../src/worker/index");
  }
}
