terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

variable "cloudflare_account_id" {
  type        = string
  description = "Cloudflare account ID from the selected Takosumi Connection."
}

variable "cloudflare_workers_subdomain" {
  type        = string
  description = "Account subdomain from the selected Takosumi Connection, without .workers.dev."
}

variable "appName" {
  type        = string
  description = "Worker name derived from the app's deployment name."
}

resource "cloudflare_workers_script" "hello" {
  account_id         = var.cloudflare_account_id
  script_name        = var.appName
  main_module        = "index.js"
  compatibility_date = "2025-01-01"
  content            = <<-JS
    export default {
      fetch() {
        return new Response('<!doctype html><meta charset="utf-8"><title>Hello Worker</title><h1>It works</h1>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    };
  JS
}

resource "cloudflare_workers_script_subdomain" "hello" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_workers_script.hello.script_name
  enabled     = true
}

output "worker_name" {
  description = "Deployed Worker script name."
  value       = cloudflare_workers_script.hello.script_name
}

output "url" {
  description = "Public workers.dev URL for the deployed Worker."
  value       = cloudflare_workers_script_subdomain.hello.enabled ? "https://${cloudflare_workers_script.hello.script_name}.${var.cloudflare_workers_subdomain}.workers.dev" : ""
}
