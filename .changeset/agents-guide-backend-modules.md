---
'@aws-cdk-blocks/create-blocks-app': patch
---

The `AGENTS.md` of a scaffolded app now says that the backend can be several files. It used to name `cdk-blocks/index.ts` as the backend, and coding agents kept adding to that one file as an app grew. The new section, "The backend is a set of modules; `index.ts` is its entry", states what the framework requires when you split it: `index.ts` is the file that is loaded, its exports are the API, a block exists only when a file that `index.ts` imports creates it, the frontend sees the types `index.ts` exports, and moving a block to another file does not change its deployed resources. It recommends declaring each namespace in `index.ts` as `export const orders = createOrdersApi(scope)`, because a bare `export { orders } from './orders.js'` leaves the namespace's methods typed `unknown` in the OpenRPC spec. Nothing changes in how an app runs; an existing app gets the text when you copy the new `AGENTS.md` into it.
