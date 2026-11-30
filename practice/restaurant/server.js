// A tiny server for the booking page. Run it with `npm start`, then open
// http://localhost:3000. It keeps bookings in memory only.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { buildBooking, isValidBooking } from "./src/booking.js";
import { isOpen } from "./src/hours.js";

const bookings = [];

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(await readFile(new URL("./public/index.html", import.meta.url)));
    return;
  }
  if (request.method === "POST" && request.url === "/api/bookings") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const booking = buildBooking(JSON.parse(body));
    if (!isValidBooking(booking) || !isOpen(booking.time)) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "We cannot take this booking." }));
      return;
    }
    bookings.push(booking);
    response.writeHead(201, { "content-type": "application/json" });
    response.end(JSON.stringify(booking));
    return;
  }
  response.writeHead(404);
  response.end();
});

server.listen(3000, "127.0.0.1", () => console.log("Open http://localhost:3000"));
