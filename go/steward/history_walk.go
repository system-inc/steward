package steward

import (
	"container/heap"
	"fmt"
)

// paintSlop is how many more commits the walk takes off its queue once it could stop, as git's own SLOP, 5, in
// revision.c's limit_list, so a merge a little out of time order on the base's side still reaches what it holds.
const paintSlop = 5

// paintedCommit is one commit the walk has read: what it says, and from which side it has been reached.
type paintedCommit struct {
	name   string
	commit commitObject
	time   int64
	// order is when it was read, so commits of one time leave the queue in the order they entered it.
	order int
	// fromCandidate and fromBase say from which side it is reachable. fromBase is only ever set of a commit the base
	// truly reaches, since it is passed only from a commit to its parents.
	fromCandidate bool
	fromBase      bool
	// walked says it has left the queue and its parents have been read.
	walked bool
}

// candidateOnly says the commit is reached from the candidate and not, so far, from the base.
func (painted *paintedCommit) candidateOnly() bool {
	return painted.fromCandidate && !painted.fromBase
}

// paintQueue is the commits still to walk, the newest committer time first.
type paintQueue []*paintedCommit

func (queue paintQueue) Len() int { return len(queue) }
func (queue paintQueue) Less(first int, second int) bool {
	if queue[first].time != queue[second].time {
		return queue[first].time > queue[second].time
	}
	return queue[first].order < queue[second].order
}
func (queue paintQueue) Swap(first int, second int) {
	queue[first], queue[second] = queue[second], queue[first]
}
func (queue *paintQueue) Push(commit any) { *queue = append(*queue, commit.(*paintedCommit)) }
func (queue *paintQueue) Pop() any {
	last := (*queue)[len(*queue)-1]
	*queue = (*queue)[:len(*queue)-1]
	return last
}

// paintedHistory is what a walk from a candidate and a base found.
type paintedHistory struct {
	// brought are the commits reached from the candidate and not from the base, the candidate first.
	brought []BroughtCommit
	// held says the base reaches the candidate itself.
	held bool
}

// holds says whether base reaches candidate, by the same walk as the commits a candidate brings.
func (read history) holds(base string, candidate string) (bool, error) {
	painted, failure := read.paint(candidate, base)
	if failure != nil {
		return false, failure
	}
	return painted.held, nil
}

// paint walks from the candidate and the base together, as git's merge-base does (commit-reach.c,
// paint_down_to_common): one queue, the newest committer time first, each commit painted from the candidate's side,
// the base's, or both. A commit taken off the queue passes its paint to its parents, reading each the first time it
// is met; the base's paint also runs on through any commit already walked, so a commit walked as the candidate's
// alone is the base's once the base turns out to reach it. Each commit is read once, so reads grow with what the
// candidate brings and how far back it forked, not with the history's length.
//
// It stops as git's rev-list does for base..candidate (revision.c, limit_list and still_interesting): when nothing is
// queued, or when every commit still queued from the candidate's side is the base's too and the newest one queued is
// older than the last commit walked as the candidate's alone, then after paintSlop more commits.
//
// Time order is only a guess at the graph's order, and a clock can be wrong. The answer's error goes one way. A
// commit is never wrongly painted the base's, since paint passes only to parents, and every commit the candidate
// truly brings is walked, since the commits between it and the candidate are the candidate's alone and keep the walk
// going until it is met. What a wrong clock can do is leave a commit the base does reach, through a merge whose time
// is older than the commits the walk stops at, painted the candidate's alone: it is then named as brought, so a rule
// for subjects may refuse a commit the base already holds, and the base may be said not to hold a candidate it does.
// Within paintSlop commits git's slop catches it, as it does for rev-list; past that it is git's hazard too, which
// git closes with generation numbers from a commit-graph file, a file this reader doesn't read. NotHeldByBase on a
// Land doesn't walk at all, since its candidate has the base as a parent.
//
// A commit it can't read whole, a parent a history that isn't shallow there doesn't hold included, and a commit
// with no committer time to order it by, end the walk with an error, never a shorter walk. A shallow history's edge
// is walked to and not past.
func (read history) paint(candidate string, base string) (paintedHistory, error) {
	painted := map[string]*paintedCommit{}
	queue := &paintQueue{}
	// candidateOnly counts the queued commits painted from the candidate's side alone.
	candidateOnly := 0
	meet := func(name string) (*paintedCommit, error) {
		if met := painted[name]; met != nil {
			return met, nil
		}
		commit, failure := read.store.readCommit(name)
		if failure != nil {
			return nil, failure
		}
		if commit.committed == nil {
			return nil, fmt.Errorf("the commit %s holds no committer time to order the walk by", name)
		}
		met := &paintedCommit{name: name, commit: commit, time: *commit.committed, order: len(painted)}
		painted[name] = met
		heap.Push(queue, met)
		return met, nil
	}
	paintCandidate := func(commit *paintedCommit) {
		if commit.fromCandidate {
			return
		}
		commit.fromCandidate = true
		if commit.candidateOnly() && !commit.walked {
			candidateOnly++
		}
	}
	// paintBase paints a commit the base's and, through every commit already walked, its parents too. Every parent of
	// a walked commit has been met, so this reads nothing.
	paintBase := func(commit *paintedCommit) {
		pending := []*paintedCommit{commit}
		for len(pending) > 0 {
			current := pending[len(pending)-1]
			pending = pending[:len(pending)-1]
			if current.fromBase {
				continue
			}
			if current.candidateOnly() && !current.walked {
				candidateOnly--
			}
			current.fromBase = true
			if current.walked && !read.shallow[current.name] {
				for _, parent := range current.commit.parents {
					pending = append(pending, painted[parent])
				}
			}
		}
	}

	met, failure := meet(candidate)
	if failure != nil {
		return paintedHistory{}, failure
	}
	paintCandidate(met)
	if met, failure = meet(base); failure != nil {
		return paintedHistory{}, failure
	}
	paintBase(met)

	walked := []*paintedCommit{}
	slop := paintSlop
	var lastCandidateTime *int64
	for queue.Len() > 0 {
		commit := heap.Pop(queue).(*paintedCommit)
		commit.walked = true
		fromCandidateAlone := commit.candidateOnly()
		if fromCandidateAlone {
			candidateOnly--
			lastCandidateTime = &commit.time
			slop = paintSlop
			walked = append(walked, commit)
		}
		if !read.shallow[commit.name] {
			for _, name := range commit.commit.parents {
				parent, failure := meet(name)
				if failure != nil {
					return paintedHistory{}, failure
				}
				if fromCandidateAlone {
					paintCandidate(parent)
				} else {
					paintBase(parent)
				}
			}
		}
		if fromCandidateAlone {
			continue
		}
		// Still interesting, as revision.c's still_interesting asks it after each commit of the base's.
		if queue.Len() == 0 {
			break
		}
		if candidateOnly > 0 || (lastCandidateTime != nil && (*queue)[0].time >= *lastCandidateTime) {
			slop = paintSlop
			continue
		}
		slop--
		if slop == 0 {
			break
		}
	}

	answered := paintedHistory{brought: []BroughtCommit{}, held: painted[candidate].fromBase}
	for _, commit := range walked {
		if commit.fromBase {
			continue
		}
		answered.brought = append(answered.brought, BroughtCommit{
			Name: commit.name, Parents: commit.commit.parents, Subject: subjectOf(commit.commit.message), Message: commit.commit.message,
		})
	}
	return answered, nil
}
