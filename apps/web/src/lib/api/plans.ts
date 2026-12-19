import type { AgentPlan, CreatePlanInput, PlanStep } from "../api-types";
import { apiFetch } from "./http";

export const plansApi = {
  listPlans: () => apiFetch<AgentPlan[]>("/api/plans", { skipCache: true }),
  getPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}`, { skipCache: true }),
  createPlan: (input: CreatePlanInput) =>
    apiFetch<AgentPlan>("/api/plans", { method: "POST", body: JSON.stringify(input) }),
  startPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/start`, { method: "POST" }),
  cancelPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/cancel`, { method: "POST" }),
  replan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/replan`, { method: "POST" }),
  editPlanSteps: (planId: string, steps: Partial<PlanStep>[]) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps`, { method: "PUT", body: JSON.stringify({ steps }) }),
  retryPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/retry`, { method: "POST" }),
  cancelPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/cancel`, { method: "POST" }),
};
