declare module "node:child_process";
declare module "node:crypto";
declare module "node:events";
declare module "node:fs";
declare module "node:fs/promises";
declare module "node:http";
declare module "node:net";
declare module "node:os";
declare module "node:path";
declare module "node:sqlite";
declare module "node:timers/promises";
declare module "node:url";
declare module "node:util";
declare module "node:zlib";

declare const process: any;
declare const Buffer: any;
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number, ...args: any[]): any;
declare function setInterval(handler: (...args: any[]) => void, timeout?: number, ...args: any[]): any;
