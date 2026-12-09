export const EXE_PLUGIN_ID = "fleet-computer-exe" as const
export const EXE_SANDBOX_VM_TAG = "outer-sandbox"
export const exeSandboxComputerTagSource = (computerId: string) => ({
  computerId,
})
