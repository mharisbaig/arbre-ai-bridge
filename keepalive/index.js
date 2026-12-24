// Cloudflare Worker: pings the bridge every 10 minutes so a caller never waits for it to wake.
export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(fetch('https://arbre-ai-bridge.onrender.com/health'));
  },
};
