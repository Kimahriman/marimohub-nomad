bind_addr            = "0.0.0.0"
disable_update_check = true
log_level            = "INFO"

client {
  # Apple Silicon Podman VMs may report zero CPU MHz to Nomad.
  cpu_total_compute = 8000
  options = {
    "driver.denylist" = "docker,exec,java,qemu"
  }
}

plugin "raw_exec" {
  config {
    enabled = true
  }
}
