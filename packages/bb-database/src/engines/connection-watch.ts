// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Closes a connection whose server has stopped acknowledging what was sent to it (DESIGN §4.2).
import fs from 'node:fs/promises';
import type { Socket } from 'node:net';

const TICK_MS = 1000;
// Reading the table can take the kernel milliseconds, so an ordinary statement never causes a read.
const QUIET_TICKS = 3;

// The kernel sets the count back to 0 when the server acknowledges anything, and doubles the wait before each
// retransmission: five of them take about seven seconds, and longer on a slow network.
const DEAD_AFTER_RETRANSMISSIONS = 5;

/** A connection in the kernel's table: both ports and the retransmissions, in hexadecimal. */
const ROW = /: \w+:(\w+) \w+:(\w+) \w+ \w+:\w+ \w+:\w+ (\w+) /g;

const hexPort = (port = 0): string => port.toString(16).toUpperCase().padStart(4, '0');

const portsOf = ({ localPort, remotePort }: Socket): string => `${hexPort(localPort)} ${hexPort(remotePort)}`;

/**
 * How often in a row the kernel has sent the same data on each of `sockets` with no acknowledgement, by `portsOf()`,
 * from its socket table (`/proc/net/tcp`). A statement that takes long has a count of 0: the server's kernel
 * acknowledges its text at once. Connections to two servers can share both ports, and then the lowest count is taken.
 * A read is not a snapshot and can miss a row; the next tick reads again.
 */
function retransmissions(table: string, sockets: Socket[]): Map<string, number> {
	const watched = new Set(sockets.map(portsOf));
	const lowest = new Map<string, number>();
	for (const [, local, remote, count] of table.matchAll(ROW)) {
		const ports = `${local} ${remote}`;
		if (!watched.has(ports)) continue;
		lowest.set(ports, Math.min(lowest.get(ports) ?? Number.POSITIVE_INFINITY, Number.parseInt(count, 16)));
	}
	return lowest;
}

interface Quiet {
	bytesRead: number;
	ticks: number;
}

/**
 * Watches the sockets of the connections in use. Node has no option for the time that sent data may stay
 * unacknowledged, TCP keep-alive does not run while there is such data, and Linux itself gives up after about 16
 * minutes. The kernel's count decides and not a timer here, so a process that was frozen or busy closes nothing by
 * waking up late. Where there is no `/proc`, nothing is closed.
 */
export class ConnectionWatch {
	private readonly inUse = new Map<Socket, Quiet>();
	private timer: NodeJS.Timeout | undefined;
	private reading = false;

	add(socket: Socket): void {
		this.inUse.set(socket, { bytesRead: socket.bytesRead, ticks: 0 });
		this.timer ??= setInterval(() => void this.tick(), TICK_MS).unref();
	}

	remove(socket: Socket): void {
		this.inUse.delete(socket);
	}

	private async tick(): Promise<void> {
		if (this.reading) return;
		if (this.inUse.size === 0) {
			clearInterval(this.timer);
			this.timer = undefined;
			return;
		}
		const waiting: [Socket, Quiet][] = [];
		for (const [socket, quiet] of this.inUse) {
			if (socket.bytesRead !== quiet.bytesRead) {
				quiet.bytesRead = socket.bytesRead;
				quiet.ticks = 0;
			} else if (++quiet.ticks >= QUIET_TICKS) waiting.push([socket, quiet]);
		}
		this.reading = true;
		try {
			await this.closeDead(waiting);
		} finally {
			this.reading = false;
		}
	}

	private async closeDead(waiting: [Socket, Quiet][]): Promise<void> {
		for (const [family, file] of [
			['IPv4', '/proc/net/tcp'],
			['IPv6', '/proc/net/tcp6'],
		]) {
			const sockets = waiting.filter(([socket]) => socket.remoteFamily === family);
			if (sockets.length === 0) continue;
			const table = await fs.readFile(file, 'utf8').catch(() => '');
			const lowest = retransmissions(
				table,
				sockets.map(([socket]) => socket),
			);
			for (const [socket, quiet] of sockets) {
				// An answer, or another borrower, can have come during the read.
				if (this.inUse.get(socket) !== quiet || socket.bytesRead !== quiet.bytesRead) continue;
				if ((lowest.get(portsOf(socket)) ?? 0) < DEAD_AFTER_RETRANSMISSIONS) continue;
				// The code of a socket that was reset: the server may have run the statement, so it does not run again.
				socket.destroy(
					Object.assign(new Error('Connection terminated: the server does not answer'), {
						code: 'ECONNRESET',
					}),
				);
			}
		}
	}
}

/** One for the process: the table covers every connection of it, so a second watch would repeat the read. */
export const connectionWatch = new ConnectionWatch();
