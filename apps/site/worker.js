// Sends www to the apex domain; everything else is the static build.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.supaknowledge.com") {
      url.hostname = "supaknowledge.com";
      return Response.redirect(url.toString(), 301);
    }
    return env.ASSETS.fetch(request);
  },
};
