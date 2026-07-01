// VARIABLES module — the single owner of the variable table (per-account variable
// library: $name → one of N values, drawn deterministically per send). CRUD + soft-delete
// under RLS + a read seam (activeVariableConfigs); the PURE rules (validate +
// drawVariableValue) live in @divulga/contracts. Wired: the Variáveis screen (CRUD), the
// campaign template @-mention picker, and assembly at send time.

export {
  listVariables,
  getVariable,
  createVariable,
  updateVariable,
  archiveVariable,
  activeVariableConfigs,
  type VariableInput,
  type ListVariablesOpts,
} from "./service.js";

export {
  rowToVariable,
  type VariableItem,
  type VariableRow,
} from "./shape.js";
