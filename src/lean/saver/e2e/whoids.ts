import { PublicKey } from "@solana/web3.js"; export { LAST, RC } from "../../rewrite/e2e/world.js";
export const ID = (k: PublicKey) => PublicKey.findProgramAddressSync([k.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
