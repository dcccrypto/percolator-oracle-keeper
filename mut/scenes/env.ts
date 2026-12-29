/** env.ts '<json>' SCRIPT ARGS.. : a script of this folder with those variables of the environment */
const [e, s, ...a] = process.argv.slice(2); Object.assign(process.env, JSON.parse(e!)); process.argv = [process.argv[0]!, `${s}.ts`, ...a]; await import(`./${s}.ts`);
