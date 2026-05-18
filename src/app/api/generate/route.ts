import { GoogleGenerativeAI } from "@google/generative-ai";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");
const model = genAI.getGenerativeModel({ model: "gemini-flash-latest" });

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_INSTRUCTION_CHARS = 2000;
const MAX_CURRENT_CODE_CHARS = 50000;

const ratelimit =
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    ? new Ratelimit({
        redis: Redis.fromEnv(),
        limiter: Ratelimit.slidingWindow(10, "1 h"),
        analytics: true,
        prefix: "lensui:generate",
      })
    : null;

function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "anon";
}

const SYSTEM_PROMPT = `
You are an expert Frontend Developer.
I will send you a screenshot of a website.
Your goal is to recreate it EXACTLY using HTML and Tailwind CSS.

STRICT RULES:
1. Return ONLY the raw HTML code. Do not wrap it in markdown backticks.
2. Use Tailwind CSS via this CDN: <script src="https://cdn.tailwindcss.com"></script>
3. Use semantic HTML5 tags.
4. For images, use: "https://placehold.co/600x400/png"
5. For icons, use FontAwesome: <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css" />
6. Make it responsive.
`;

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);

    if (ratelimit) {
      const { success, limit, remaining, reset } = await ratelimit.limit(ip);
      if (!success) {
        return new Response(
          JSON.stringify({ error: "Rate limit exceeded. Try again later." }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Limit": String(limit),
              "X-RateLimit-Remaining": String(remaining),
              "X-RateLimit-Reset": String(reset),
              "Retry-After": String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))),
            },
          }
        );
      }
    }

    const contentLength = Number(req.headers.get("content-length") ?? 0);
    if (contentLength > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "Payload too large" }), { status: 413 });
    }

    const body = await req.json();
    const { image, currentCode, instruction } = body;

    if (!image || typeof image !== "string") {
      return new Response(JSON.stringify({ error: "No image provided" }), { status: 400 });
    }

    if (!image.startsWith("data:image/")) {
      return new Response(JSON.stringify({ error: "Invalid image format" }), { status: 400 });
    }

    const commaIdx = image.indexOf(",");
    if (commaIdx === -1) {
      return new Response(JSON.stringify({ error: "Invalid image encoding" }), { status: 400 });
    }
    const base64Data = image.slice(commaIdx + 1);
    const header = image.slice(0, commaIdx);
    const mimeType = header.split(";")[0].split(":")[1];

    const allowedMime = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    if (!allowedMime.has(mimeType)) {
      return new Response(JSON.stringify({ error: "Unsupported image type" }), { status: 400 });
    }

    const imageBytes = Math.floor((base64Data.length * 3) / 4);
    if (imageBytes > MAX_IMAGE_BYTES) {
      return new Response(JSON.stringify({ error: "Image too large (max 3MB)" }), { status: 413 });
    }

    if (instruction && typeof instruction === "string" && instruction.length > MAX_INSTRUCTION_CHARS) {
      return new Response(JSON.stringify({ error: "Instruction too long" }), { status: 400 });
    }
    if (currentCode && typeof currentCode === "string" && currentCode.length > MAX_CURRENT_CODE_CHARS) {
      return new Response(JSON.stringify({ error: "Current code too long" }), { status: 400 });
    }

    let finalPrompt = SYSTEM_PROMPT;

    if (instruction && currentCode) {
      finalPrompt = `
        You are an expert Frontend Developer.
        CONTEXT: The user has an existing HTML file and wants to make a change.
        CURRENT HTML: ${currentCode}
        USER INSTRUCTION: "${instruction}"
        TASK: Apply the instruction. Return the FULL HTML. Ensure Tailwind/FontAwesome links remain. Return ONLY raw HTML.
      `;
    }

    const result = await model.generateContent([
      finalPrompt,
      {
        inlineData: {
          data: base64Data,
          mimeType: mimeType,
        },
      },
    ]);

    const response = await result.response;
    const text = response.text();
    const cleanCode = text.replace(/```html/g, "").replace(/```/g, "").replace(/^Here is the.*/i, "");

    return new Response(JSON.stringify({ code: cleanCode }), { status: 200 });
  } catch (error) {
    console.error("Error generating code:", error);
    return new Response(JSON.stringify({ error: "Failed to generate code" }), { status: 500 });
  }
}
