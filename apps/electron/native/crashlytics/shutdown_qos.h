#pragma once

#include <dispatch/dispatch.h>
#include <mach/mach.h>
#include <pthread.h>
#include <pthread/qos.h>

// XNU's MAXPRI_THROTTLE is 4. A worker can be descheduled in
// _pthread_set_properties_self before libpthread reflects its new QoS.
// Check the kernel scheduling state and leave sleeping workers alone.
static int quit_worker_is_throttled(const thread_extended_info_data_t *state) {
  return state->pth_run_state == TH_STATE_RUNNING &&
         state->pth_priority == 4 && state->pth_curpri <= 4;
}

static void release_quit_override(void *context) {
  pthread_override_qos_class_end_np((pthread_override_t)context);
}

static unsigned int assist_quit_worker(thread_t port) {
  thread_extended_info_data_t state = {0};
  mach_msg_type_number_t length = THREAD_EXTENDED_INFO_COUNT;
  if (thread_info(port, THREAD_EXTENDED_INFO, (thread_info_t)&state, &length) != KERN_SUCCESS ||
      !quit_worker_is_throttled(&state)) return 0;

  pthread_t worker = pthread_from_mach_thread_np(port);
  if (!worker || worker == pthread_self()) return 0;
  pthread_override_t token =
      pthread_override_qos_class_start_np(worker, QOS_CLASS_USER_INITIATED, 0);
  if (!token) return 0;

  // A worker may exit or its pthread address may be recycled during
  // enumeration. The token retains its own port and can be ended safely.
  if (pthread_from_mach_thread_np(port) != worker) {
    pthread_override_qos_class_end_np(token);
    return 0;
  }
  // The JS loop is stopping. Bound the donation on a system queue.
  dispatch_after_f(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC),
                   dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
                   token, release_quit_override);
  return 1;
}

// Called once after all cancellable quit events and application drains.
// Normal Chromium shutdown still owns all outstanding work.
static unsigned int assist_quit_workers(void) {
  const mach_port_t task = mach_task_self();
  thread_act_array_t threads = NULL;
  mach_msg_type_number_t count = 0;
  if (task_threads(task, &threads, &count) != KERN_SUCCESS) return 0;

  unsigned int assisted = 0;
  for (mach_msg_type_number_t i = 0; i < count; ++i) {
    assisted += assist_quit_worker(threads[i]);
    mach_port_deallocate(task, threads[i]);
  }
  vm_deallocate(task, (vm_address_t)threads, count * sizeof(*threads));
  return assisted;
}
