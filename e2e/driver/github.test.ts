import { describe, expect, it } from "vitest";
import { timedOutAtGitHub } from "./github.js";

const d = (over: Partial<Parameters<typeof timedOutAtGitHub>[0]>) => ({ statusCode: 200, status: "OK", duration: 0.2, response: "", ...over });

describe("timedOutAtGitHub", () => {
  it("is true for GitHub's timeout status", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "Timed out" }))).toBe(true);
  });
  it("is true for no answer after 9 s or more", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 10 }))).toBe(true);
  });
  it("is false for a Worker error with a body", () => {
    expect(timedOutAtGitHub(d({ statusCode: 500, status: "Internal Server Error", duration: 9.8, response: '{"outcome":"error"}' }))).toBe(false);
  });
  it("is false for an empty 5xx from the Worker", () => {
    expect(timedOutAtGitHub(d({ statusCode: 504, status: "Bad Gateway", duration: 10 }))).toBe(false);
  });
  it("is false for a Worker-side 504 or 408 whose status text says timeout", () => {
    expect(timedOutAtGitHub(d({ statusCode: 504, status: "Gateway Timeout", duration: 10 }))).toBe(false);
    expect(timedOutAtGitHub(d({ statusCode: 408, status: "Request Timeout", duration: 1 }))).toBe(false);
  });
  it("draws the line at 9 s", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 9 }))).toBe(true);
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 8.9 }))).toBe(false);
  });
  it("is false for a late 202 or 200", () => {
    expect(timedOutAtGitHub(d({ statusCode: 202, duration: 9.5, response: '{"accepted":true}' }))).toBe(false);
    expect(timedOutAtGitHub(d({ statusCode: 200, duration: 9.5 }))).toBe(false);
  });
  it("is false for the missing-field defaults", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 0 }))).toBe(false);
  });
});
