// VARIABLES module — the single owner of variable_v2 (the NEW per-account variable
// library: $name → one of N values, drawn deterministically per send). CRUD + soft-delete
// under RLS; the PURE rules (validate + drawVariableValue) live in @divulga/contracts.
// FOUNDATION — NOT wired to template/assembly/API/UI yet; we connect it in the template
// redesign. Coexists with the legacy variable/variable_value until then.

export {
  listVariables,
  getVariable,
  createVariable,
  updateVariable,
  archiveVariable,
  type VariableInput,
  type ListVariablesOpts,
} from "./service.js";

export {
  rowToVariable,
  type VariableItem,
  type VariableRow,
} from "./shape.js";
