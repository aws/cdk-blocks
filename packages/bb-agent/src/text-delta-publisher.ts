// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Most text (in UTF-16 code units) that waits while a publish is under way. It bounds the tokens a
 * model generates that nobody receives when publishing stalls, and it bounds a joined chunk: a code
 * unit takes at most 6 bytes in JSON, so far under Realtime's 128 KiB message limit.
 */
const MAX_PENDING_LENGTH = 2_048;

/**
 * Publishes the text deltas of a turn in order, one publish at a time, while the model streams. A
 * delta that arrives while nothing is being published goes out at once, as it is; the deltas that
 * arrive during a publish go out together in the next one.
 *
 * Call {@link flush} before publishing any other chunk, and before leaving the turn: once it has
 * settled, no publish is under way and none will start.
 *
 * Both methods throw the error of a publish that failed, and no publish starts after that.
 */
export class TextDeltaPublisher {
	private pending = '';
	private publishing: Promise<void> | undefined;
	private failure: { error: unknown } | undefined;

	constructor(private readonly publish: (text: string) => Promise<void>) {}

	/** Queue a delta. Await it before reading the model again: it waits while too much text is queued. */
	async push(text: string): Promise<void> {
		while (this.publishing && this.pending && this.pending.length + text.length > MAX_PENDING_LENGTH) {
			await this.publishing;
		}
		if (this.failure) throw this.failure.error;
		this.pending += text;
		if (!this.publishing) this.publishPending();
	}

	/** Wait until every queued delta is published. */
	async flush(): Promise<void> {
		while (this.publishing) await this.publishing;
		if (this.failure) throw this.failure.error;
	}

	/** `publishing` never rejects: nobody may be awaiting it, so a failure is kept for the next call. */
	private publishPending(): void {
		const text = this.pending;
		this.pending = '';
		this.publishing = this.publish(text).then(
			() => {
				this.publishing = undefined;
				if (this.pending) this.publishPending();
			},
			(error: unknown) => {
				this.failure = { error };
				this.pending = '';
				this.publishing = undefined;
			},
		);
	}
}
