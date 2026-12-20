variable "app_base_url" {
  type = string
}

job "marimohub" {
  datacenters = ["dc1"]
  type        = "service"

  group "hub" {
    network {
      mode = "host"
      port "http" {
        static = 3000
      }
    }

    task "hub" {
      driver = "raw_exec"

      config {
        command = "/usr/local/bin/node"
        args    = ["/app/dist/index.mjs"]
      }

      env {
        NODE_ENV                              = "production"
        PORT                                  = "3000"
        MARIMOHUB_STATIC_ROOT                 = "/app/public"
        MARIMOHUB_STORAGE_BACKEND             = "fs"
        MARIMOHUB_STORAGE_FS_ROOT             = "/app/storage"
        MARIMOHUB_AUTH_BACKEND                = "dev"
        MARIMOHUB_AUTH_DEV_EMAIL              = "dev@localhost"
        MARIMOHUB_AUTH_SESSION_SECRET         = "raw-exec-dev-session-secret-not-for-production"
        MARIMOHUB_APP_BASE_URL                = var.app_base_url
        MARIMOHUB_COMPUTE_BACKEND             = "library"
        MARIMOHUB_COMPUTE_LIBRARY             = "/opt/marimohub/compute.mjs"
        MARIMOHUB_COMPUTE_PROFILES            = "small,medium,large"
        MARIMOHUB_COMPUTE_PROFILE_OVERRIDE    = "editors"
        MARIMOHUB_NOMAD_ADDR                  = "http://127.0.0.1:4646"
        MARIMOHUB_NOMAD_CLIENT_HOST           = "127.0.0.1"
        MARIMOHUB_NOMAD_DEFAULT_JOB           = "small"
        MARIMOHUB_NOMAD_OWNER                 = "raw-exec-compose"
        MARIMOHUB_NOMAD_AGENT_SECRET          = "raw-exec-dev-agent-secret-not-for-production"
        MARIMOHUB_NOMAD_READY_TIMEOUT_MS      = "300000"
        MARIMOHUB_SANDBOX_EXPOSURE            = "proxy"
        MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED = "true"
        MARIMOHUB_RUN_MAINTENANCE             = "true"
      }

      resources {
        cpu    = 500
        memory = 1024
      }
    }
  }
}
