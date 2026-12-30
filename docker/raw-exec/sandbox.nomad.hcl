variable "job_id" {
  type = string
}

variable "cpu" {
  type = number
}

variable "memory" {
  type = number
}

job "marimohub-sandbox" {
  id          = var.job_id
  name        = var.job_id
  datacenters = ["dc1"]
  type        = "batch"

  parameterized {
    payload       = "required"
    meta_required = ["owner", "sandbox", "generation", "createdAt"]
    meta_optional = ["userId"]
  }

  group "sandbox" {
    network {
      mode = "host"
      port "agent" {
        static = 2717
      }
      port "kernel" {
        static = 2718
      }
    }

    restart {
      attempts = 0
      mode     = "fail"
    }

    reschedule {
      attempts  = 0
      unlimited = false
    }

    task "sandbox" {
      driver       = "raw_exec"
      kill_timeout = "15s"

      config {
        command = "/opt/marimohub/venv/bin/python3"
        args    = ["/etc/marimohub/raw-exec/sandbox.py"]
      }

      dispatch_payload {
        file = "agent-token"
      }

      env {
        MARIMOHUB_AGENT_BIND_IP = "127.0.0.1"
        MARIMOHUB_AGENT_PORT    = "2717"
      }

      resources {
        cpu    = var.cpu
        memory = var.memory
      }
    }
  }
}
