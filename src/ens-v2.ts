// ENSv2 on Sepolia: the contracts Clade uses to own its namespace and publish agent records.
//
// Addresses are the "Sepolia (ENSv2)" set from docs.ens.domains/learn/deployments, checked on-chain on
// December 6, 2026: the live Universal Resolver (0xeEeE…EeEe) reads ROOT_REGISTRY = RootRegistry below,
// RootRegistry.getSubregistry("eth") = ethRegistry, and ethRegistrar.ETH_REGISTRY() = ethRegistry.
// Every contract is source-verified on Sourcify (chain 11155111); the ABIs below are taken from that source.
import { encodeFunctionData, getAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";

export const ensV2 = {
  rootRegistry: getAddress("0xb458d6a3a77919449d03e7a6903c26827c1ec43f"),
  ethRegistry: getAddress("0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4"),
  ethRegistrar: getAddress("0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3"),
  userRegistryImpl: getAddress("0x0822d199699f0a9d378617817a1439663234a126"),
  permissionedResolverImpl: getAddress("0x115eb53f0c60696633855f90b138178fb40b2b2c"),
  verifiableFactory: getAddress("0xda70306c98e97ece36f997a21368e53298572991"),
  // ENS's own Sepolia payment token for .eth rent (StandardRentPriceOracle accepts it; mint is open on testnet).
  mockUsdc: getAddress("0x240b0316df57887dbbe58b586508b19e633a14aa"),
} as const;

export const oneYear = 31_536_000n;

export const registrarAbi = parseAbi([
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) view returns (bytes32)",
  "function commitmentAt(bytes32 commitment) view returns (uint64)",
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
  "function MAX_COMMITMENT_AGE() view returns (uint64)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
]);

export const registryAbi = parseAbi([
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
]);

export const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
  "function verifyContract(address proxy) view returns (address)",
]);

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function mint(address to, uint256 amount)",
]);

const initAbi = parseAbi([
  "struct Grant { address account; uint256 roleBitmap; }",
  "function initialize(Grant[] grants)",
  "function initialize(Grant[] grants, bytes[] calls)",
]);

const admin = (role: bigint) => role << 128n;
const withAdmin = (...roles: bigint[]) => roles.reduce((all, role) => all | role | admin(role), 0n);

// RegistryRolesLib (UserRegistry)
export const registryRole = {
  registrar: 1n << 0n, unregister: 1n << 12n, renew: 1n << 16n,
  setSubregistry: 1n << 20n, setResolver: 1n << 24n, canTransfer: 1n << 28n,
} as const;
// PermissionedResolverLib
export const resolverRole = { setAddress: 1n << 0n, setText: 1n << 4n, setData: 1n << 24n } as const;

// The namespace owner may register, renew, retire and re-point agent subnames, and grant those roles on.
export const namespaceRootRoles = withAdmin(
  registryRole.registrar, registryRole.unregister, registryRole.renew, registryRole.setSubregistry, registryRole.setResolver,
);
// Roles the owner keeps on each agent subname token.
export const subnameRoles = withAdmin(
  registryRole.unregister, registryRole.renew, registryRole.setSubregistry, registryRole.setResolver,
) | registryRole.canTransfer;
// The owner can write every Clade record and later grant a scoped price-only role to a delegate (#12).
export const resolverAdminRoles = withAdmin(resolverRole.setAddress, resolverRole.setText, resolverRole.setData);

// Deterministic CREATE2 salts: rerunning setup finds the same contracts instead of deploying new ones.
export const proxySalt = (purpose: string) => BigInt(keccak256(toHex(`clade:ensv2:${purpose}`)));

export function userRegistryInit(owner: Address): Hex {
  return encodeFunctionData({ abi: initAbi, functionName: "initialize", args: [[{ account: owner, roleBitmap: namespaceRootRoles }]] });
}

export function resolverInit(owner: Address, recordCalls: Hex[]): Hex {
  return encodeFunctionData({
    abi: initAbi, functionName: "initialize", args: [[{ account: owner, roleBitmap: resolverAdminRoles }], recordCalls],
  });
}

// The rent label of a direct .eth name ("clade" for "clade.eth").
export function ethLabel(root: string) {
  const match = /^([a-z0-9-]{3,63})\.eth$/.exec(root);
  if (!match) throw new Error("Use a plain second-level .eth name such as clade.eth");
  return match[1]!;
}
