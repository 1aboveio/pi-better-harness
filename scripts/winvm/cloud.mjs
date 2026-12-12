import { CvmReadTimeout, sessionTag, tool } from "./session.mjs";
import { bootstrapScript, run } from "./tat.mjs";

const filter = (Name, value) => ({ Name, Values: [value] });

export async function connect(c) {
  const credential = {
    secretId: process.env.TENCENTCLOUD_SECRET_ID, secretKey: process.env.TENCENTCLOUD_SECRET_KEY,
    token: process.env.TENCENTCLOUD_SESSION_TOKEN,
  };
  if (!credential.secretId || !credential.secretKey) throw new Error("Inject dedicated Tencent Cloud credentials into the local environment.");
  const clients = {};
  for (const [service, version] of Object.entries({ sts: "v20180813", cvm: "v20170312", vpc: "v20170312", cbs: "v20170312", tat: "v20201028" })) {
    const sdk = await import(`tencentcloud-sdk-nodejs-${service}`);
    clients[service] = new sdk.default[service][version].Client({
      region: c.region, credential, profile: { httpProfile: { reqTimeout: 30 } },
    });
  }
  const { Type, AccountId } = await clients.sts.GetCallerIdentity({});
  if (!Type || Type.toLowerCase() === "root" || AccountId !== c.account) throw new Error("Expected a dedicated non-root identity in the configured account.");
  const { default: COS } = await import("cos-nodejs-sdk-v5");
  const cos = new COS({ SecretId: credential.secretId, SecretKey: credential.secretKey, SecurityToken: credential.token, Protocol: "https:", Timeout: 60_000 });
  return provider(clients, cos, c);
}

export function storagePolicy(acl, versions, rules) {
  if (acl.ACL !== "private" || !versions.VersioningConfiguration || versions.VersioningConfiguration.Status) {
    throw new Error("COS bucket must be private and never versioned.");
  }
  const expires = rules.Rules?.some(rule => {
    const prefix = rule.Filter?.Prefix ?? rule.Prefix ?? "";
    return rule.Status === "Enabled" && "winvm/".startsWith(prefix) &&
      Object.keys(rule.Filter || {}).every(k => k === "Prefix") && Number(rule.Expiration?.Days) === 1;
  });
  if (!expires) throw new Error("COS needs an enabled one-day expiration covering winvm/.");
}

export function provider({ cvm, vpc, cbs, tat }, cos, c) {
  const bucket = { Bucket: c.bucket, Region: c.region };
  function object(s, name) { return { ...bucket, Key: `winvm/${s.id}/${name}` }; }
  async function read(client, action, params, remaining) {
    if (!remaining) return client[action](params);
    // The generated action methods take a callback. The SDK's request method
    // accepts an AbortSignal while retaining the configured 30s HTTP timeout.
    const timeLeft = remaining();
    if (!timeLeft) throw new Error(`Polling deadline elapsed before ${action}.`);
    const signal = AbortSignal.timeout(timeLeft);
    try {
      return await client.request(action, params, { signal });
    } catch (error) {
      if (client !== cvm || error.requestId || (!signal.aborted &&
          error.message !== "network timeout at: https://cvm.tencentcloudapi.com/")) throw error;
      throw new CvmReadTimeout(error.message, { cause: error });
    }
  }
  return {
    async preflight() {
      const [network, vpcs, sg, images, acl, versions, rules, policy] = await Promise.all([
        vpc.DescribeSubnets({ SubnetIds: [c.subnet] }), vpc.DescribeVpcs({ VpcIds: [c.vpc] }),
        vpc.DescribeSecurityGroupPolicies({ SecurityGroupId: c.securityGroup }),
        cvm.DescribeImages({ ImageIds: [c.image], InstanceType: c.instanceType }),
        cos.getBucketAcl(bucket), cos.getBucketVersioning(bucket), cos.getBucketLifecycle(bucket),
        cos.getBucketPolicy(bucket).catch(error => {
          if (error.statusCode === 404 && (error.ErrorStatus === "Policy Not Found" || ["NoSuchPolicy", "NoSuchPolicyVersion"].includes(error.error?.Code))) return null;
          throw error;
        }),
      ]);
      storagePolicy(acl, versions, rules);
      if (policy) throw new Error("Use a dedicated private COS bucket without a bucket policy. Grant the operator access through CAM.");
      const dedicated = resource => resource?.TagSet?.some(t => t.Key === "managed-by" && t.Value === tool);
      const networkVpc = vpcs.VpcSet?.find(v => v.VpcId === c.vpc);
      if (!dedicated(networkVpc) || networkVpc.IsDefault) throw new Error("The VPC must be dedicated to winvm and tagged managed-by=pi-harness-winvm.");
      const subnet = network.SubnetSet?.find(s => s.SubnetId === c.subnet && s.VpcId === c.vpc);
      if (!subnet || subnet.IsDefault || !dedicated(subnet) ||
          !subnet.Zone?.startsWith(c.region + "-") || !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(subnet.CidrBlock)) {
        throw new Error("Expected a dedicated, tagged verification subnet in the configured VPC.");
      }
      const routes = await vpc.DescribeRouteTables({ RouteTableIds: [subnet.RouteTableId] });
      const table = routes.RouteTableSet?.find(r => r.RouteTableId === subnet.RouteTableId && r.VpcId === c.vpc);
      if (!Array.isArray(table?.RouteSet) || table.RouteSet.some(r => r.Enabled !== false && !["LOCAL", "NAT"].includes(r.GatewayType))) {
        throw new Error("The test subnet route table may contain only local and NAT routes.");
      }
      const ingress = sg.SecurityGroupPolicySet?.Ingress;
      if (!Array.isArray(ingress) || ingress.some(rule => rule.Action !== "DROP")) throw new Error("Security group must deny all inbound traffic.");
      const image = images.ImageSet?.[0];
      if (image?.ImageId !== c.image || image.ImageType !== "PUBLIC_IMAGE" || image.ImageSource !== "OFFICIAL" ||
          image.Architecture !== "x86_64" || image.ImageState !== "NORMAL" || !/Windows Server (2022|2025)/i.test(image.OsName) || image.ImageSize > 80) {
        throw new Error("Selected image must be an available official Windows Server 2022/2025 x64 image fitting 80 GB.");
      }
      return subnet;
    },
    async quote(request) {
      const { Placement, InstanceChargeType, InstanceType, InstanceCount, ImageId, SystemDisk, InternetAccessible, VirtualPrivateCloud } = request;
      const { Price } = await cvm.InquiryPriceRunInstances({ Placement, InstanceChargeType, InstanceType, InstanceCount, ImageId, SystemDisk, InternetAccessible, VirtualPrivateCloud });
      const item = Price?.InstancePrice;
      const hourly = item?.UnitPriceDiscount ?? item?.UnitPrice;
      if (item?.ChargeUnit !== "HOUR" || !Number.isFinite(hourly) || hourly <= 0) throw new Error("Missing or unexpected hourly CVM quote.");
      const network = Price.BandwidthPrice;
      if (InternetAccessible.PublicIpAssigned) {
        const cost = network?.UnitPriceDiscount ?? network?.UnitPrice;
        if (network?.ChargeUnit !== "HOUR" || !Number.isFinite(cost) || cost <= 0) throw new Error("Missing hourly public bandwidth quote.");
        return hourly + cost;
      }
      if (network?.UnitPrice) throw new Error("Unexpected bandwidth charge for private egress.");
      return hourly;
    },
    async create(request) {
      const { InstanceIdSet } = await cvm.RunInstances(request);
      if (InstanceIdSet?.length !== 1 || !InstanceIdSet[0]) throw new Error("Unexpected CVM allocation response.");
      return InstanceIdSet[0];
    },
    async find(s, remaining) {
      const Filters = [s.instance ? filter("instance-id", s.instance) : filter("tag:" + sessionTag, s.id)];
      const { InstanceSet } = await read(cvm, "DescribeInstances", { Filters }, remaining);
      if (!Array.isArray(InstanceSet) || InstanceSet.length > 1) throw new Error("CVM lookup returned an ambiguous result.");
      return InstanceSet[0];
    },
    async timer(s, remaining) {
      const { ActionTimers } = await read(cvm, "DescribeInstancesActionTimer", { InstanceIds: [s.instance] }, remaining);
      return ActionTimers?.find(t => t.InstanceId === s.instance && t.TimerAction === "TerminateInstances" &&
        t.Status === "UNDO" && Date.parse(t.ActionTime) === Date.parse(s.expires));
    },
    async online(s) {
      const { AutomationAgentSet } = await tat.DescribeAutomationAgentStatus({ InstanceIds: [s.instance] });
      return AutomationAgentSet?.some(a => a.InstanceId === s.instance && a.Environment === "Windows" && a.AgentStatus === "Online");
    },
    async bootstrap(s) {
      await run(tat, s, bootstrapScript, { bootstrap: true, seconds: 600 });
      const versions = await run(tat, s, [
        "$id.Name", "(Get-CimInstance Win32_OperatingSystem).Caption", "node -p 'process.arch'", "node --version", "npm --version", "git --version", "exit $LASTEXITCODE",
      ].join("\n"));
      console.log(versions.trimEnd());
    },
    run: (s, script, options) => run(tat, s, script, options),
    terminate: id => cvm.TerminateInstances({ InstanceIds: [id] }),
    async ordinaryAddress(vm, remaining) {
      if (vm.PublicIpAddresses?.length !== 1) return false;
      const { AddressSet } = await read(vpc, "DescribeAddresses", { Filters: [
        filter("address-type", "WanIP"), filter("address-ip", vm.PublicIpAddresses[0]),
      ] }, remaining);
      return AddressSet?.find(a => a.AddressType?.toLowerCase() === "wanip" && a.InstanceId === vm.InstanceId)?.AddressId;
    },
    async addressGone(id) {
      const { AddressSet } = await vpc.DescribeAddresses({ Filters: [filter("address-type", "WanIP"), filter("address-id", id)] });
      return Array.isArray(AddressSet) && AddressSet.length === 0;
    },
    async disksGone(s) {
      const Filters = [s.disk ? filter("disk-id", s.disk) : filter("tag:" + sessionTag, s.id)];
      const { DiskSet } = await cbs.DescribeDisks({ Filters });
      return Array.isArray(DiskSet) && DiskSet.length === 0;
    },
    upload: (s, key, body) => cos.putObject({ ...object(s, key), Body: body }),
    async url(s, name, Method) {
      const Expires = Math.min(300, Math.floor((Date.parse(s.expires) - Date.now()) / 1000));
      if (Expires < 1) throw new Error("Session expired.");
      return new Promise((resolve, reject) => cos.getObjectUrl({ ...object(s, name), Method, Expires },
        (err, data) => err ? reject(err) : resolve(data.Url)));
    },
    async download(s, key, Output) { await cos.getObject({ ...object(s, key), Output }); },
    remove: (s, name) => cos.deleteObject(object(s, name)),
    async cleanStorage(s) {
      const prefix = `winvm/${s.id}/`;
      for (let page = 0; page < 10; page++) {
        const { Contents } = await cos.getBucket({ ...bucket, Prefix: prefix, MaxKeys: 100 });
        if (!Array.isArray(Contents)) throw new Error("Invalid COS listing during teardown.");
        if (!Contents.length) return;
        for (const { Key } of Contents) {
          if (!Key.startsWith(prefix) || !/^[0-9a-f-]{36}\.(?:tar\.gz|result)$/.test(Key.slice(prefix.length))) {
            throw new Error("Unexpected COS object in the session prefix. Inspect it before cleanup.");
          }
          await cos.deleteObject({ ...bucket, Key });
        }
      }
      throw new Error("Session storage cleanup is still pending. Retry down.");
    },
  };
}
