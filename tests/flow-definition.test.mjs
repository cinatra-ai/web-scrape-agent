// The definition this agent ships: which flow it is, which model it asks for,
// what its start step asks a person, where its model step calls, and what the
// run ends on. A change of the flow changes this file in the same pull request.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components;
const cinatra = oas.metadata.cinatra;
const titlesAndTypes = (list) => Object.fromEntries(list.map((entry) => [entry.title, entry.type]));

// The connections as sorted text, so that their place in the file does not count.
const dataWires = oas.data_flow_connections
  .map((c) => `${c.source_node.$component_ref}.${c.source_output} > ${c.destination_node.$component_ref}.${c.destination_input}`)
  .sort();
const controlWires = oas.control_flow_connections
  .map((c) => c.from_node.$component_ref + (c.from_branch ? "." + c.from_branch : "") + " > " + c.to_node.$component_ref)
  .sort();

// Every call to the application's model bridge, also inside a flow that another step runs.
const modelCalls = (value) => {
  if (!value || typeof value !== "object") return [];
  const own = value.component_type === "ApiNode" && String(value.url).includes("/api/llm-bridge") ? [value] : [];
  return [...own, ...Object.values(value).flatMap(modelCalls)];
};

// The start step's inputs that nothing accounts for. A person is asked for an
// input, or it is declared as plumbing; one in neither list is silently left to
// the caller. The flow that a map step runs for each entry asks nobody: there the
// lists do not count, and the map step has to be given every input.
const givenTo = (flow, step) =>
  new Set(
    flow.data_flow_connections
      .filter((edge) => edge.destination_node.$component_ref === step)
      .map((edge) => edge.destination_input),
  );
const openInputs = (flow, at = "", runBy = []) => {
  const open = [];
  for (const [id, component] of Object.entries(flow.$referenced_components ?? {})) {
    if (component.component_type === "StartNode") {
      const lists = component.metadata?.cinatra ?? {};
      const listed = [...(lists.required ?? []), ...(lists.hidden ?? [])];
      for (const { title } of component.inputs ?? []) {
        const settled = runBy.length > 0 ? runBy.every((fed) => fed.has("iterated_" + title)) : listed.includes(title);
        if (!settled) open.push(at + id + ": " + title);
      }
    }
    if (component.component_type === "MapNode" && component.subflow?.component_type === "Flow") {
      open.push(...openInputs(component.subflow, at + id + ".", [givenTo(flow, id)]));
    }
    if (component.component_type === "Flow") {
      const steps = Object.entries(flow.$referenced_components)
        .filter(([, c]) => c.component_type === "MapNode" && c.subflow?.$component_ref === id)
        .map(([step]) => givenTo(flow, step));
      open.push(...openInputs(component, at + id + ".", steps));
    }
  }
  return open;
};

test("the definition is an Agent Spec 26.1.0 flow that names this package", () => {
  assert.equal(oas.agentspec_version, "26.1.0");
  assert.equal(oas.component_type, "Flow");
  assert.equal(pkg.name, "@cinatra-ai/web-scrape-agent");
  assert.equal(cinatra.packageName, pkg.name);
});

test("the flow asks for this model and nothing else", () => {
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai", preferredModel: "gpt-5.5" });
});

test("the flow declares the web search as its only toolbox", () => {
  assert.deepEqual(cinatra.toolboxes, ["web_search"]);
});

test("the model step calls the application's model bridge under this agent's id and names no skill path", () => {
  const calls = modelCalls(oas);
  assert.deepEqual(calls.map((step) => step.id), ["extract"]);
  for (const step of calls) {
    assert.equal(step, refs[step.id]);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
    assert.equal(step.http_method, "POST");
    assert.deepEqual(step.data.cinatra_llm, cinatra.llm);
    assert.equal(step.data.agent_id, "web-scrape-agent");
    // The bridge finds the skill from the agent id; a path here would bypass that.
    assert.equal(step.data.skill_source_path, undefined);
  }
});

test("the start step asks for these inputs and declares the others as plumbing", () => {
  assert.equal(oas.start_node.$component_ref, "start");
  const { required, hidden } = refs.start.metadata.cinatra;
  // The run asks for these one after the other, so their order counts.
  assert.deepEqual(required, ["seedUrls", "outputSchemaSource", "instructions"]);
  assert.deepEqual([...hidden].sort(), ["cinatra_run_id", "followLinks", "maxDepth", "maxUrls", "outputSchema"]);
  assert.deepEqual([...required, ...hidden].sort(), refs.start.inputs.map((i) => i.title).sort());
  assert.deepEqual(oas.inputs.map((i) => i.title).sort(), refs.start.inputs.map((i) => i.title).sort());
});

test("every start step input is asked for, declared as plumbing or given by the map step", () => {
  assert.deepEqual(openInputs(oas), []);
});

test("a second model call inside a flow that a step runs is counted", () => {
  const flow = structuredClone(oas);
  flow.$referenced_components.one_entry = {
    component_type: "Flow",
    $referenced_components: { second_call: { ...refs.extract, id: "second_call" } },
  };
  const ids = modelCalls(flow).map((step) => step.id);
  assert.equal(ids.length, modelCalls(oas).length + 1);
  assert.ok(ids.includes("second_call"));
});

test("an input that the map step does not give is reported, also when it is listed", () => {
  const flow = structuredClone(oas);
  const start = {
    component_type: "StartNode",
    inputs: [{ title: "extra", type: "string" }],
    metadata: { cinatra: { hidden: ["extra"] } },
  };
  flow.$referenced_components.one_entry = {
    component_type: "Flow",
    $referenced_components: { one_entry_start: start },
  };
  flow.$referenced_components.each_entry = {
    component_type: "MapNode",
    subflow: { $component_ref: "one_entry" },
  };
  assert.deepEqual(openInputs(flow), ["one_entry.one_entry_start: extra"]);
  const fed = { destination_node: { $component_ref: "each_entry" }, destination_input: "iterated_extra" };
  flow.data_flow_connections.push(fed);
  assert.deepEqual(openInputs(flow), []);
});

test("the run ends on these values", () => {
  for (const outputs of [refs.end.outputs, oas.outputs]) {
    assert.deepEqual(titlesAndTypes(outputs), {
      items: "array",
      sourceUrls: "array",
      extractionNotes: "string",
      failures: "array",
    });
  }
});

// An input or output that is a list says so at json_schema.items. A list inside such
// a schema is plain JSON Schema; tests/array-items-declared.test.mjs reads those.
const JSON_TYPES = ["array", "boolean", "integer", "number", "object", "string"];
const listsWithoutItemType = (value) => {
  if (!value || typeof value !== "object") return [];
  const declared = value.component_type ? [...(value.inputs ?? []), ...(value.outputs ?? [])] : [];
  const missing = declared
    .filter((entry) => entry.type === "array" && !JSON_TYPES.includes(entry.json_schema?.items?.type))
    .map((entry) => value.id + ": " + entry.title);
  return [...missing, ...Object.values(value).flatMap(listsWithoutItemType)];
};

test("every input and output that is a list names its item type", () => {
  assert.deepEqual(listsWithoutItemType(oas), []);
});

test("a list without an item type is reported, and a list inside a schema is no declaration", () => {
  for (const items of [undefined, {}, { type: "" }]) {
    const flow = structuredClone(oas);
    flow.$referenced_components.extract.outputs.find((o) => o.title === "failures").json_schema = { items };
    assert.deepEqual(listsWithoutItemType(flow), ["extract: failures"]);
  }
  const flow = structuredClone(oas);
  const { items } = flow.$referenced_components.extract.outputs.find((o) => o.title === "failures").json_schema;
  items.properties.tried = { type: "array", items: { type: "string" } };
  assert.deepEqual(listsWithoutItemType(flow), []);
});

test("the steps run in this order and hand on these values", () => {
  assert.deepEqual(controlWires, [
    "extract > end",
    "read_schema > extract",
    "schema_ref > read_schema",
    "schema_road > schema_source",
    "schema_source.artifact > schema_ref",
    "schema_source.default > extract",
    "start > schema_road",
  ]);
  assert.deepEqual(dataWires, [
    "extract.extractionNotes > end.extractionNotes",
    "extract.failures > end.failures",
    "extract.items > end.items",
    "extract.sourceUrls > end.sourceUrls",
    "read_schema.text > extract.schemaText",
    "schema_ref.output > read_schema.schemaArtifactId",
    "schema_road.output > schema_source.road",
    "start.cinatra_run_id > read_schema.cinatra_run_id",
    "start.followLinks > extract.followLinks",
    "start.instructions > extract.instructions",
    "start.maxDepth > extract.maxDepth",
    "start.maxUrls > extract.maxUrls",
    "start.outputSchema > extract.outputSchema",
    "start.outputSchema > schema_road.outputSchema",
    "start.outputSchemaSource > extract.outputSchemaSource",
    "start.outputSchemaSource > schema_ref.outputSchemaSource",
    "start.outputSchemaSource > schema_road.outputSchemaSource",
    "start.seedUrls > extract.seedUrls",
  ]);
});
