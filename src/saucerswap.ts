import { getAddress } from "viem";

// Allowlisted SaucerSwap V1 testnet contracts for the treasury's single HBAR -> SAUCE route.
export const saucerswapRouter = getAddress("0x0000000000000000000000000000000000004b40");
export const saucerswapRouterId = "0.0.19264";
export const saucerswapFactory = getAddress("0x00000000000000000000000000000000000026e7");
export const saucerswapPool = getAddress("0xfe7cc3ceb7b1128bfc3889184e2d5561bf74bfb3");
export const saucerswapPath = [
  getAddress("0x0000000000000000000000000000000000003ad2"), // WHBAR
  getAddress("0x0000000000000000000000000000000000120f46"), // SAUCE 0.0.1183558
] as const;
