# Building Block API Design Guidelines

These guidelines apply to every AWS CDK Blocks Building Block, first-party or customer-authored. They keep APIs consistent across blocks and extensible without breaking changes.

This file holds only rules that need judgment or that no check enforces yet. A rule that a test or lint enforces is not repeated here: the failing check is the documentation. When implementation work settles a question that applies to more than one block, add it here under the next free `G` number, or clarify the existing guideline in place. Numbers are stable because reviews and other documents cite them; a missing number is a guideline that moved into a check.

## G1: Options Objects Over Positional Parameters

A constructor takes `scope`, `id`, and one options object. A method takes its required arguments, then one optional options object last.

Adding a field to an options object is not a breaking change. Adding a positional parameter is, even an optional one.

## G2: Favor Client-Safe Return Types

A method returns one of three kinds of value. Prefer the first two, because an `ApiNamespace` method can pass them to the frontend unchanged.

| Kind | Use it for | Crosses the wire as |
|------|-----------|---------------------|
| Plain data: objects, arrays, primitives, `null` | Data the caller reads | JSON |
| Transferable (G15) | A capability the caller uses on the client | A `__blocks` descriptor that client middleware hydrates |
| Server-only: a Building Block instance | Something used only on the server | Nothing; it cannot be serialized |

An `ApiNamespace` method returns plain data or a Transferable, never a Building Block instance. The compiler does not check this: `ApiMethodMap` accepts any return type, so the mistake appears only when the client receives a stripped object.

Return data as a plain object, not a class instance. JSON serialization drops the prototype, so methods disappear and `instanceof` fails on the client.

Document a server-only return value as such in the method's JSDoc.

## G3: Null for Absence, Throw for Failure

A read of an item that does not exist returns `null`. A violated precondition, such as a failed conditional write or a missing session, throws.

Not-found is ordinary control flow. Throwing for it forces a `try`/`catch` around every lookup.

## G4: Async by Default

A method that touches storage, the network, or state returns a `Promise`, even when the first implementation is synchronous.

A synchronous signature cannot become asynchronous later without breaking every caller.

## G5: Use AsyncIterable for Unbounded Result Sets

A method that can return an unbounded number of results returns an `AsyncIterable`, not an array and not a page with a token. The implementation paginates internally.

Pagination tokens are a detail of the underlying service. Exposing them gives each block a different result shape.

An `AsyncIterable` cannot be returned from an `ApiNamespace` method. Collect the results into plain data inside the method, or return a Transferable (G15) for client-side streaming.

When callers need page control, for example to resume a listing in a later request, offer it in addition to iteration, as `Results.cursor` does in `bb-kv-store`.

## G6: Typed Error Constants

Reuse the AWS SDK error name when the error is a condition the customer asked for, the name is clear without knowing the service, and searching for it finds useful results. `ConditionalCheckFailedException` qualifies.

Coin a CDK Blocks name when the AWS name is a generic bucket (`ValidationException`), describes infrastructure that the block hides (`ProvisionedThroughputExceededException` on an on-demand table), or would confuse a customer who does not know the service.

Customers match on these names in `catch` blocks, so a name is part of the public API once it ships.

## G7: Constructor is the Only Side Effect

Declare all infrastructure through the constructor and its options. Do not design a method that creates or changes infrastructure after construction, such as one that adds an index to an existing store.

Infrastructure is derived at synth time from constructor calls. A method that adds infrastructure must also work during synth, which makes it a second, less visible place where resources are declared. The few methods that do this, such as `setEnv` on the compute blocks, are exceptions that each need a reason.

## G8: Prefer Narrow Types Over Broad Ones

Use a string literal union when the set of values is closed and stable. Use `string` with documented conventions when the set will grow. Use `number` for numeric values.

A narrow type catches mistakes at compile time. A union that gains members breaks consumers who switch over it exhaustively.

## G9: fromExisting() for External Resources

A static `fromExisting()` returns a reference to a pre-existing resource. The caller passes that reference in the constructor options. `fromExisting()` does not take a `scope` and does not return a Building Block.

```typescript
const store = new KVStore(scope, 'legacy', {
	table: KVStore.fromExisting('my-existing-table'),
});
```

Scope registration, permission grants, and infrastructure decisions happen in the constructor. A factory that returns an instance is a second entry point that must repeat all of them.

Whether a block supports existing resources at all is a product decision for that block.

## G10: No Leaking AWS Primitives

A public method signature does not expose AWS SDK types or service-specific identifiers such as ARNs. The exception is the argument of `fromExisting()`, which names an AWS resource by design.

Customers should not need to import `@aws-sdk/*` to use a block. An SDK type in a signature ties the public API to one SDK version, so an SDK upgrade becomes a breaking change.

## G11: Document Everything Agents Need

Every public method has JSDoc with a one-line description, a `@param` for each parameter, a `@returns`, a `@throws` naming the error constant for each catchable error, and at least one usage example.

The class JSDoc states when to use the block, when not to use it and what to use instead, the practices that matter for correct use, and how it scales (throughput limits, cost model, latency).

The package `README.md` covers the same four topics in depth. The README is the source of truth and the class JSDoc is its condensed form.

Coding agents choose a block from the class documentation and call a method from its JSDoc. Missing or vague documentation produces the wrong block or the wrong call.

## G12: Avoid Overloads

Vary behavior with an options object, not with overloads. Give two operations that mean different things two method names.

Overloads make editor hints ambiguous and JSDoc harder to attach, and agents often pick the wrong signature.

## G13: Scope Extends, Not Wraps

A Building Block class extends `Scope` or a `Scope` subclass. It does not hold a scope in a field.

The scope hierarchy is how the build discovers infrastructure, how permissions propagate, and how `fullId` is computed. A wrapper is invisible to all three.

## G14: Method Naming Conventions

A method name signals what the operation does, what it returns, and how it scales. Use the same verb for the same meaning in every block, so that callers can predict behavior without reading the documentation.

| Verb | Meaning | Returns |
|------|---------|---------|
| `get` | Read one item by key | `Promise<T \| null>` |
| `put` | Write one item: upsert, full replace | `Promise<void>` |
| `delete` | Remove one item by key | `Promise<void>` |
| `getBatch` | Read several items by key | `Promise<(T \| null)[]>`, in the order of the keys |
| `putBatch`, `deleteBatch` | Write or remove several items | `Promise<void>` |
| `query` | Read the items that match an indexed condition; cost grows with the result | `AsyncIterable` (G5) |
| `scan` | Enumerate every item; cost grows with the collection | `AsyncIterable` (G5) |
| `require*` | Assert a condition; throw when it does not hold | `Promise<T>`, never `null` |
| `check*` | Test a condition | `Promise<boolean>` |
| `getCurrent*` | Read a value from the request context | `Promise<T \| null>` |

`put` always means upsert with full replace, as in `PutItem` and `PutObject`. For a write that must not overwrite, use `put` with `{ ifNotExists: true }`, not a `create` method.

`scan` is named after the DynamoDB operation so that its cost is visible at the call site. Use `query` only when the caller supplies indexed key conditions.

Offer a batch method only when the AWS service has a native batch API with a real performance advantage, such as `BatchWriteItem` or `DeleteObjects`. A batch method that loops over single-item calls misleads callers about cost; let them compose `Promise.all()` themselves. A batch method chunks to the service limit internally, and a partial failure throws with enough detail to identify the failed items.

For dispatching work: `send` is point-to-point delivery, `publish` is fan-out to subscribers, `emit` records telemetry, and `submit` enqueues work and returns a handle to track it.

A method that gives the client a live object, such as `getChannel`, returns a Transferable (G15).

For new data operations, avoid these verbs:

| Avoid | Use | Reason |
|-------|-----|--------|
| `create` | `put` with `{ ifNotExists: true }` | `create` implies the call is not idempotent |
| `set`, `update` | `put` | `put` is the AWS term; `update` implies a partial patch, which should be named `patch` |
| `fetch` | `get` | Ambiguous with the Fetch API |
| `remove` | `delete` | `delete` is the AWS SDK term |
| `find` | `query` or `scan` | Does not say whether it returns one item or many |
| `list` | `scan` | Understates the cost of a full enumeration |
| `invoke` | A domain verb such as `submit` or `send` | Too generic |

## G15: Transferables for Client-Side Live Objects

Use a Transferable when a method returns a capability that the caller uses on the client, such as a channel to subscribe to or an upload handle. A Transferable is an object that works on the server and has a `toJSON()` method returning a descriptor tagged with `__blocks`. Client middleware that the block registers turns the descriptor back into a working client object. `RealtimeChannel` and `RealtimeChannelDescriptor` in `packages/bb-realtime/src/types.ts` are the reference.

`toJSON()` is used instead of a custom hook because `JSON.stringify()` already calls it, at any nesting depth, so the API handler needs no knowledge of Transferables.

Rules:

1. `__blocks` is a reserved field name. Customer data must not use it, or client middleware will treat the data as a descriptor.
2. `toJSON()` returns plain JSON-serializable data: no functions and no circular references.
3. The exported type is the hydrated client object, not the descriptor. The customer's editor must show the methods, never the `{ __blocks: ... }` shape.
4. The server object and the hydrated client object expose the same method signatures, so that code using the object reads the same on both sides.
5. A block that defines a Transferable calls `registerClientMiddleware()` in its constructor, in both the mock and the AWS entry. Without the middleware the raw descriptor reaches app code, and the failure appears only in a browser.
6. The mock returns a working Transferable with `toJSON()`, so that local development exercises the same serialization path.

Transferables are for capabilities only. A method that returns data returns a plain object (G2).

## G16: Accept Standard Schema for Runtime Validation

A block that accepts a schema for runtime validation accepts any [Standard Schema](https://standardschema.dev/) `StandardSchemaV1`, not the type of one library. Zod (3.24+), Valibot (1.0+), and ArkType (2.0+) all implement it.

Customers keep the schema library they already use, and the block infers its item type from the schema without depending on that library.

Make the schema optional when a type parameter gives enough safety without it, as in the storage blocks and `AsyncJob`. Require it only when the schema is the block's single source of both the type and the validation, as in `Realtime.namespace(schema)`.

## G17: BB-Produced ApiNamespaces Use `createApi()`

A block that ships its own client-callable methods exposes them through a method named `createApi()` that takes no parameters and returns an `ApiNamespace`. The block chooses the namespace's scope and id; the customer chooses the export name.

```typescript
export const authApi = auth.createApi();
```

Use this only for method sets that the block implements, such as the sign-in state machine of `Auth`. When the customer writes the method bodies, the customer constructs the `ApiNamespace`.

## G18: Don't Expose Options That Misrepresent Cost

Do not offer a parameter or option that implies an optimization the underlying service does not perform. Before adding a filtering or scoping option, ask whether the service uses it to reduce the work done or only to filter results after the work is done. In the second case, leave the option out and document why.

Callers read the available options as guidance on how to use the API. `KVStore.scan()` has no `prefix` option, because a DynamoDB scan reads every item whatever the filter, and a prefix read belongs in `query()` on a store with a sort key. `FileBucket.scan({ prefix })` has one, because S3 lists by prefix without reading the other objects.

## Design document

Each block's design document is `packages/bb-<name>/DESIGN.md`. The `create-block` scaffolder generates its skeleton. It is written for people who extend or debug the block, and it covers what the README and the code do not:

- Infrastructure: the AWS resources created, their configuration, permissions, naming, and removal policy.
- Mock implementation: how the mock stores data and where it matches AWS on purpose.
- Mock and AWS differences: a table of parity gap, impact, and mitigation. List every known gap, each with a mitigation or an explicit "no mitigation" and the reason.
- Serialization, when the block stores or transmits customer data: the formats and whether values are validated at runtime.
- Design decisions: each choice that a reader would otherwise question, with the alternative that was rejected.
- Open questions: anything unresolved.
