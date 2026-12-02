/**
 * Loopback fake of a Chrome DevTools endpoint: `GET /json/version` names a
 * WebSocket URL, and the socket (a minimal RFC 6455 server: text frames,
 * client masking, close) answers CDP commands through `handle`. Lets tests
 * drive the browser pack's real `WebSocket` client without a browser.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export interface CdpMessage {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

export interface CdpEvent {
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

/** The reply to one command; `events` are sent right after it, in order. */
export type CdpHandler = (msg: CdpMessage) => { result?: unknown; error?: { message: string }; events?: CdpEvent[] };

export class FakeCdpServer {
	readonly received: CdpMessage[] = [];
	readonly sockets = new Set<Socket>();
	closedByClient = 0;
	private readonly server: Server;
	private readonly handle: CdpHandler;

	constructor(handle: CdpHandler) {
		this.handle = handle;
		this.server = createServer((req, res) => {
			if (req.url === "/json/version") {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ Browser: "Fake/1.0", webSocketDebuggerUrl: `${this.wsUrl}` }));
				return;
			}
			res.statusCode = 404;
			res.end();
		});
		this.server.on("upgrade", (req, socket: Socket) => {
			const key = req.headers["sec-websocket-key"];
			const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			this.sockets.add(socket);
			socket.on("close", () => this.sockets.delete(socket));
			socket.on("error", () => {});
			let buf = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buf = Buffer.concat([buf, chunk]);
				for (;;) {
					const frame = readFrame(buf);
					if (!frame) break;
					buf = buf.subarray(frame.length);
					if (frame.opcode === 0x8) {
						this.closedByClient++;
						socket.end(Buffer.from([0x88, 0x00]));
						return;
					}
					if (frame.opcode !== 0x1) continue;
					const msg = JSON.parse(frame.payload.toString("utf8")) as CdpMessage;
					this.received.push(msg);
					const { events = [], ...reply } = this.handle(msg);
					socket.write(textFrame(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), ...reply })));
					for (const ev of events) socket.write(textFrame(JSON.stringify(ev)));
					// An unsolicited event no one listens for, which the client must ignore.
					socket.write(textFrame(JSON.stringify({ method: "Page.frameNavigated", params: {} })));
				}
			});
		});
	}

	get httpUrl(): string {
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	get wsUrl(): string {
		return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/devtools/browser/fake`;
	}

	async start(): Promise<void> {
		await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
	}

	async stop(): Promise<void> {
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((r) => this.server.close(() => r()));
	}
}

function readFrame(buf: Buffer): { opcode: number; payload: Buffer; length: number } | undefined {
	if (buf.length < 2) return undefined;
	const opcode = buf[0]! & 0x0f;
	const masked = (buf[1]! & 0x80) !== 0;
	let len = buf[1]! & 0x7f;
	let off = 2;
	if (len === 126) {
		if (buf.length < 4) return undefined;
		len = buf.readUInt16BE(2);
		off = 4;
	} else if (len === 127) {
		if (buf.length < 10) return undefined;
		len = Number(buf.readBigUInt64BE(2));
		off = 10;
	}
	const maskOff = off;
	if (masked) off += 4;
	if (buf.length < off + len) return undefined;
	const payload = Buffer.from(buf.subarray(off, off + len));
	if (masked) for (let i = 0; i < len; i++) payload[i] = payload[i]! ^ buf[maskOff + (i % 4)]!;
	return { opcode, payload, length: off + len };
}

function textFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const n = payload.length;
	const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x81, 127]), bigLength(n)]);
	return Buffer.concat([head, payload]);
}

function bigLength(n: number): Buffer {
	const b = Buffer.alloc(8);
	b.writeBigUInt64BE(BigInt(n));
	return b;
}
