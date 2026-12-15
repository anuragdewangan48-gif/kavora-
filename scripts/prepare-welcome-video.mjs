import { copyFile, mkdir } from 'node:fs/promises';
const directory = new URL('../public/', import.meta.url);
await mkdir(directory, { recursive: true });
await copyFile(new URL('../gemini-omni-1.2-flash_a_Create_a_premium,_ci.mp4', import.meta.url), new URL('kavora-showcase.mp4', directory));
