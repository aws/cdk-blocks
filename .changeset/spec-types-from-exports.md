---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

`npm run spec` (`cdk-blocks generate spec`) now takes method types only from the API namespaces `cdk-blocks/index.ts` exports, as TypeScript resolves them, however each one is declared. An export TypeScript cannot type is described as `unknown`, with a warning naming its methods, and never takes the types of a same-named method in another namespace. Several descriptions are more precise as a result: a destructured parameter (`{ id }: Item`) has its type instead of `unknown`; a parameter with a default value in a namespace built by a helper no longer accepts `null`, a destructured one is named as written instead of `arg0`, and a rest parameter after fixed ones is described instead of left out; a method that starts with `_` in such a namespace is typed; and a handler that returns different objects has the methods of all of them described. The values of an `enum` in the spec may be listed in a different order.
