import { mkdir, rename, rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as esbuild from "esbuild"
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..")
const output=resolve(root,"dist/index.js")
const staged=resolve(root,"dist/.index.js.tmp")
export async function build(){
 await mkdir(dirname(output),{recursive:true})
 await esbuild.build({entryPoints:[resolve(root,"src/index.ts")],outfile:staged,bundle:true,format:"esm",platform:"node",target:"node22",external:["@opencode-ai/plugin","@opencode-ai/sdk","jsonc-parser","node:*"],logLevel:"silent"})
 await rename(staged,output); return output
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{console.log(`built ${await build()}`)}catch(error){await rm(staged,{force:true});console.error(error);process.exitCode=1}
}
