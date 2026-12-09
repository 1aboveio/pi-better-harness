import { randomUUID } from "node:crypto";

export const tool = "pi-harness-winvm";
export const sessionTag = "winvm-session";
export const regions = ["ap-hongkong", "ap-singapore"];
const types = ["SA5.LARGE8", "S5.LARGE8"];

export function config(input) {
  const { account, region, vpc, subnet, securityGroup, bucket, image = "img-9tzezztj", egress = "private", instanceType = types[0] } = input;
  if (!/^\d+$/.test(account) || typeof account !== "string" || !regions.includes(region) ||
      !/^vpc-[a-z0-9]+$/.test(vpc) || !/^subnet-[a-z0-9]+$/.test(subnet) ||
      !/^sg-[a-z0-9]+$/.test(securityGroup) || !/^[a-z0-9-]+-\d+$/.test(bucket) ||
      !/^img-[a-z0-9]+$/.test(image) || !types.includes(instanceType) || !["private", "instance"].includes(egress)) {
    throw new Error("Invalid winvm configuration. Check the account, region, dedicated network, bucket, image and instance type in docs/winvm.md.");
  }
  return { account, region, vpc, subnet, securityGroup, bucket, image, instanceType, egress };
}

export function ttlMinutes(value = "2h") {
  const match = /^(\d+)(h|m)$/.exec(value);
  const minutes = match && Number(match[1]) * (match[2] === "h" ? 60 : 1);
  if (!(minutes >= 30 && minutes <= 120)) throw new Error("TTL must be 30m through 2h.");
  return minutes;
}

// Raised only by the explicitly bounded CVM read calls.
export class CvmReadTimeout extends Error {}

export async function poll(label, timeoutMs, probe) {
  const end = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, end - Date.now());
  let lastTimeout;
  while (remaining() > 0) {
    try {
      const result = await probe(remaining);
      if (result && remaining() > 0) return result;
    } catch (error) {
      if (!(error instanceof CvmReadTimeout)) throw error;
      lastTimeout = error;
    }
    const delay = Math.min(3000, remaining());
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  }
  throw new Error(`Timed out waiting for ${label}.${lastTimeout ? ` ${lastTimeout.message}` : ""}`, { cause: lastTimeout });
}

export function instanceRequest(c, subnet, session) {
  // CVM atomically claims the same primary private IP for every start in this subnet,
  // including starts from different machines with independent local journals.
  const octets = subnet.CidrBlock.split("/")[0].split(".").map(Number);
  octets[3] += 6;
  return {
    Placement: { Zone: subnet.Zone }, InstanceChargeType: "POSTPAID_BY_HOUR", InstanceCount: 1,
    InstanceType: c.instanceType, ImageId: c.image, SystemDisk: { DiskType: "CLOUD_BSSD", DiskSize: 80 },
    VirtualPrivateCloud: { VpcId: c.vpc, SubnetId: c.subnet, PrivateIpAddresses: [octets.join(".")] },
    InternetAccessible: c.egress === "instance"
      ? { PublicIpAssigned: true, InternetMaxBandwidthOut: 2, InternetChargeType: "BANDWIDTH_POSTPAID_BY_HOUR" }
      : { PublicIpAssigned: false, InternetMaxBandwidthOut: 0 },
    SecurityGroupIds: [c.securityGroup], EnhancedService: { AutomationService: { Enabled: true } },
    ClientToken: session.id, InstanceName: tool,
    TagSpecification: [{ ResourceType: "instance", Tags: [
      { Key: "managed-by", Value: tool }, { Key: sessionTag, Value: session.id },
    ] }],
    ActionTimer: { TimerAction: "TerminateInstances", ActionTime: session.expires },
  };
}

export function assertOwned(vm, s) {
  const has = (key, value) => vm.Tags?.some(t => t.Key === key && t.Value === value);
  if (!has("managed-by", tool) || !has(sessionTag, s.id) || (s.instance && vm.InstanceId !== s.instance) ||
      vm.VirtualPrivateCloud?.SubnetId !== s.config.subnet || vm.VirtualPrivateCloud?.VpcId !== s.config.vpc) {
    throw new Error("Instance ownership or network changed. Inspect its tags and local journal.");
  }
}

export async function down(cloud, s, save, wait = poll) {
  if (!s) return;
  const vm = await cloud.find(s);
  if (vm) {
    assertOwned(vm, s);
    if (vm.DataDisks?.length || (vm.PublicIpAddresses?.length && s.config.egress !== "instance")) throw new Error("Unexpected attached disk or public IP. Inspect the instance before teardown.");
    if (s.config.egress === "instance" && vm.PublicIpAddresses?.length) {
      s.address = await cloud.ordinaryAddress(vm);
      if (!s.address) throw new Error("Could not verify the instance-bound public address. Inspect the attachment before teardown.");
    }
    s.instance = vm.InstanceId;
    s.observed = true;
    s.disk = vm.SystemDisk?.DiskId || s.disk;
    save(s);
    if (vm.InstanceState !== "TERMINATING") await cloud.terminate(s.instance);
    await wait("CVM termination", 180_000, async remaining => !(await cloud.find(s, remaining)));
  } else if (!s.observed && Date.now() < Date.parse(s.expires) + 300_000) {
    throw new Error("Create outcome is unknown. Keep the journal and retry down after CVM lists the instance or after expiry plus five minutes.");
  }
  await cloud.cleanStorage(s);
  await wait("system disk release", 180_000, () => cloud.disksGone(s));
  if (s.address) await wait("ordinary public address release", 180_000, () => cloud.addressGone(s.address));
  save(null);
}

export async function up(cloud, c, existing, { minutes, budget }, save, report, wait = poll) {
  if (existing) {
    const vm = await cloud.find(existing);
    if (vm) assertOwned(vm, existing);
    if (vm?.InstanceState !== "RUNNING" || !existing.ready || Date.parse(existing.expires) <= Date.now()) {
      throw new Error("Previous session is not running, expired or provisioning was interrupted. Run winvm down to reconcile it first.");
    }
    if (!await cloud.timer(existing)) throw new Error("Termination timer is missing or changed. Run winvm down.");
    return existing;
  }
  const s = { id: randomUUID(), config: c, expires: new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z") };
  const subnet = await cloud.preflight(c);
  const request = instanceRequest(c, subnet, s);
  const hourly = await cloud.quote(request);
  const estimate = Math.ceil(hourly * minutes / 60 * 100) / 100;
  report(`Account ${c.account}, ${c.region}/${subnet.Zone}, ${c.instanceType}, ${minutes} min: estimated CVM charge ${estimate} in account billing currency (${Number(hourly.toFixed(4))}/h). Any existing NAT and COS usage are billed separately.`);
  if (budget === undefined) return;
  if (!Number.isFinite(budget) || budget <= 0 || estimate > budget) throw new Error("Estimated CVM charge exceeds the approved budget, or the budget is invalid.");
  save(s); // Survives a lost RunInstances response or process interruption.
  try {
    s.instance = await cloud.create(request);
    save(s);
    const vm = await wait("owned CVM visibility", 60_000, remaining => cloud.find(s, remaining));
    assertOwned(vm, s);
    s.observed = true;
    s.disk = vm.SystemDisk?.DiskId;
    save(s);
    await wait("cloud termination timer", 45_000, remaining => cloud.timer(s, remaining));
    await wait("Windows TAT agent", 480_000, () => cloud.online(s));
    if (c.egress === "instance") {
      s.address = await wait("instance-bound public address", 60_000, async remaining => {
        const current = await cloud.find(s, remaining);
        if (!current) return false;
        assertOwned(current, s);
        return cloud.ordinaryAddress(current, remaining);
      });
      save(s);
    }
    await cloud.bootstrap(s);
    s.ready = true;
    save(s);
    return s;
  } catch (error) {
    // A service rejection with a request ID is distinct from a lost HTTP response.
    if (!s.instance && error.requestId && /^(InvalidParameter(?:Value)?|UnauthorizedOperation|LimitExceeded|ResourceInsufficient|VpcIpIsUsed)(\.|$)/.test(error.code)) {
      save(null);
      throw error;
    }
    try { await down(cloud, s, save, wait); }
    catch (cleanup) { throw new Error(`${error.message} Cleanup pending: ${cleanup.message} Retry winvm down.`); }
    throw error;
  }
}
