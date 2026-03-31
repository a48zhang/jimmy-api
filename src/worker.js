import { handleRequest } from "./openai-proxy.js";

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
