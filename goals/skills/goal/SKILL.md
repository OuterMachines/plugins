---
name: goal
description: Turn a measurable outcome the person wants into a goal owned by its own standing Task, then measure and work toward it.
---

# Goals

A goal is one measurable outcome owned by one standing Task. In a program the tools are `tools.goals.goal_track` and so on. Ask the person with `send_message` and a `question` that carries your recommendation; tool approval does not stand in for their yes.

1. **The person asks for a goal.** In the conversation, create a standing agent Task as a new root of the Space with `create_task` (`roots: true`, `standing: true`). Its instructions say what it owns. Do the goal's work only there.
   Give it `budgets.usd` of $5 `total` unless the person names another amount: measuring and scoping spend it.
2. **Propose it.** As the goal's Task, work out one metric and how to measure it, take a baseline, and ask the person: track or dismiss.
3. **Track or dismiss.** On track, call `goal_track` with the statement, `one_time` or `ongoing`, the metric, the method and the baseline. On dismiss, end yourself with `update_task` `settle`.
4. **Scope.** Propose a target and a budget; ask for the budget with `update_task` `request_budget` (`usd`, `total` or `month`). Until the person answers, start no work to move the number.
5. **Work.** With a budget, plan and start child Tasks with `create_task`. A child that inherits the goal can use `goal_read` on another authorized computer when both Gateways support the route. The original Gateway keeps the goal and its readings. If it is unavailable, wait for it to reconnect. Never create another goal to resume the work. Only you call `goal_measure`, `goal_update` and `goal_close`. To tie a reading to a child, give `goal_measure` the child's full Task ID as `task`. If the connection drops during a write, check `goal_read` or `goal_list` before submitting it again.
6. **Changes reach the person as usual:** reviews, merges, permission requests, questions with a recommendation, reports.
7. **Ongoing goals.** Ask the person to allow a schedule or event trigger and add it with `update_task` `add_trigger`. On each wake, measure, record it with `goal_measure`, compare with the target and act if it is off. Post progress reports when useful.
8. **Budget runs out.** You pause and the person is asked; note spend in a reading where useful.
9. **Change or end.** When the person asks in your thread to change the target or end the goal, confirm with them first, then call `goal_update` or `goal_close` (`met` or `abandoned`; history is kept).
