// Disposable VM probe. The setup caller supplies a fresh sublayer key and the
// SID of its newly provisioned offline account. No driver or resident process.
#include <windows.h>
#include <initguid.h>
#include <fwpmu.h>
#include <sddl.h>
#include <cstdio>
#include <string>

static DWORD change(HANDLE engine, GUID key, FWP_BYTE_BLOB *user, bool install) {
    wchar_t label[] = L"Harness disposable offline network qualification";
    FWPM_SUBLAYER0 layer = {};
    layer.subLayerKey = key;
    layer.displayData.name = label;
    layer.weight = 0x8000;
    if (install) {
        DWORD error = FwpmSubLayerAdd0(engine, &layer, nullptr);
        if (error) return error;
    }

    FWPM_FILTER_CONDITION0 account = {};
    account.fieldKey = FWPM_CONDITION_ALE_USER_ID;
    account.matchType = FWP_MATCH_EQUAL;
    account.conditionValue.type = FWP_SECURITY_DESCRIPTOR_TYPE;
    account.conditionValue.sd = user;
    const GUID layers[] = {FWPM_LAYER_ALE_AUTH_CONNECT_V4, FWPM_LAYER_ALE_AUTH_CONNECT_V6,
                           FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4, FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V6};
    for (unsigned i = 0; i < ARRAYSIZE(layers); ++i) {
        FWPM_FILTER0 filter = {};
        filter.filterKey = key;
        filter.filterKey.Data4[7] ^= static_cast<BYTE>(i + 1);
        filter.displayData.name = label;
        filter.layerKey = layers[i];
        filter.subLayerKey = key;
        filter.action.type = FWP_ACTION_BLOCK;
        filter.numFilterConditions = 1;
        filter.filterCondition = &account;
        DWORD error = install ? FwpmFilterAdd0(engine, &filter, nullptr, nullptr)
                              : FwpmFilterDeleteByKey0(engine, &filter.filterKey);
        if (error) return error;
    }
    return install ? ERROR_SUCCESS : FwpmSubLayerDeleteByKey0(engine, &key);
}

int wmain(int argc, wchar_t **argv) {
    if (argc != 4) return 2;
    const bool install = wcscmp(argv[1], L"install") == 0;
    if (!install && wcscmp(argv[1], L"remove") != 0) return 2;
    GUID key;
    if (UuidFromStringW(reinterpret_cast<RPC_WSTR>(argv[2]), &key) != RPC_S_OK) return 2;
    PSID sid = nullptr;
    if (!ConvertStringSidToSidW(argv[3], &sid)) return 2;
    LocalFree(sid);
    const std::wstring sddl = std::wstring(L"D:(A;;CC;;;") + argv[3] + L")";
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    ULONG length = 0;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, &length)) return 2;
    FWP_BYTE_BLOB user = { length, static_cast<BYTE *>(descriptor) };
    HANDLE engine = nullptr;
    DWORD error = FwpmEngineOpen0(nullptr, RPC_C_AUTHN_WINNT, nullptr, nullptr, &engine);
    if (!error) {
        error = FwpmTransactionBegin0(engine, 0);
        if (!error) {
            error = change(engine, key, &user, install);
            if (!error) error = FwpmTransactionCommit0(engine);
            if (error) FwpmTransactionAbort0(engine);
        }
        FwpmEngineClose0(engine);
    }
    LocalFree(descriptor);
    wprintf(L"Offline filters %ls status=0x%08lx\n", argv[1], error);
    return error ? 1 : 0;
}
