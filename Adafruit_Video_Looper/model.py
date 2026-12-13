# Copyright 2015 Adafruit Industries.
# Author: Tony DiCola
# License: GNU GPLv2, see LICENSE.txt
import os
import random
import time
from dataclasses import dataclass
from os.path import basename
from typing import Optional, Union

random.seed()

class Movie:
    """Representation of a movie"""

    def __init__(self, target:str , title: Optional[str] = None,
                 repeats: int = 1, duration: float = 0):
        """Create a playlist from the provided list of movies."""
        self.target = target
        self.filename = basename(target)
        self.title = title
        self.repeats = int(repeats)
        self.playcount = 0
        self.duration = float(duration)  # Duration in seconds for broadcast mode
        self.content_type = self._detect_content_type()

    def _detect_content_type(self):
        """Detect content type from file extension."""
        ext = os.path.splitext(self.target)[1].lower().lstrip('.')
        if ext in ('nes', 'fds', 'nsf'):
            return 'nes'
        return 'video'

    def was_played(self):
        if self.repeats > 1:
            # only count up if its necessary, to prevent memory exhaustion if player runs a long time
            self.playcount += 1
        else:
            self.playcount = 1

    def clear_playcount(self):
        self.playcount = 0
        
    def finish_playing(self):
        self.playcount = self.repeats+1

    def has_duration(self):
        """Check if duration has been set."""
        return self.duration > 0

    def __lt__(self, other):
        return self.target < other.target

    def __eq__(self, other):
        if isinstance(other, str):
            return self.filename == other
        if isinstance(other, Movie):
            return self.target == other.target
        return False

    def __str__(self):
        return "{0} ({1})".format(self.filename, self.title) if self.title else self.filename

    def __repr__(self):
        return repr((self.target, self.filename, self.title, self.repeats, self.playcount))

class Playlist:
    """Representation of a playlist of movies."""

    def __init__(self, movies):
        """Create a playlist from the provided list of movies."""
        self._movies = movies
        self._index = None
        self._next = None

    def get_next(self, is_random, resume = False) -> Movie:
        """Get the next movie in the playlist. Will loop to start of playlist
        after reaching end.
        """
        # Check if no movies are in the playlist and return nothing.
        if len(self._movies) == 0:
            return None
        
        # Check if next movie is set and jump directly there:
        if self._next is not None:
            next=self._next
            self._next = None # reset next
            self._index=self._movies.index(next)
            return next
        
        # Start Random movie
        if is_random:
            self._index = random.randrange(0, self.length())
        else:
            # Start at the first movie or resume and increment through them in order.
            if self._index is None:
                if resume:
                    try:
                        with open('playlist_index.txt', 'r') as f:
                            self._index = int(f.read())
                    except FileNotFoundError:
                        self._index = 0
                else:
                    self._index = 0
            else:
                self._index += 1
                
            # Wrap around to the start after finishing.
            if self._index >= self.length():
                self._index = 0

        if resume:
            with open('playlist_index.txt','w') as f:
                f.write(str(self._index))

        return self._movies[self._index]
    
    # sets next by filename or Movie object or index
    def set_next(self, thing: Union[Movie, str, int]):
        if isinstance(thing, Movie):
            if (thing in self._movies):
                self._next = thing
        elif isinstance(thing, str):
            if thing in self._movies:
                self._next = self._movies[self._movies.index(thing)]
            elif thing[0:1] in ("+","-"):
                self._next = self._movies[(self._index+int(thing))%self.length()]
        elif isinstance(thing, int):
            if thing >= 0 and thing <= self.length():
                self._next = self._movies[thing]
        else:
            self._next = None
        self.clear_all_playcounts()
        self._movies[self._index].finish_playing() #set the current to max playcount so it will not get played again
       
    # sets next relative to current index
    def seek(self, amount:int):
        self.set_next((self._index+amount)%self.length())

    def length(self):
        """Return the number of movies in the playlist."""
        return len(self._movies)

    def clear_all_playcounts(self):
        for movie in self._movies:
            movie.clear_playcount()


@dataclass
class BroadcastSelection:
    movie: Optional[Movie]
    seek_offset: float = 0
    loop: Optional[int] = None
    loop_position: Optional[float] = None


class BroadcastClock:
    """Shared broadcast clock that can be paused.

    State is one immutable `(start_time, paused_at)` tuple swapped with a
    single assignment, so readers on any thread see a consistent pair
    without a lock. Writers run on the web thread only.
    """

    def __init__(self, start_time=None):
        self._state = (time.time() if start_time is None else start_time,
                       None)

    def elapsed(self):
        """Seconds of broadcast time; frozen while paused."""
        start, paused_at = self._state
        now = paused_at if paused_at is not None else time.time()
        return max(0.0, now - start)

    @property
    def paused(self):
        return self._state[1] is not None

    def pause(self):
        start, paused_at = self._state
        if paused_at is None:
            self._state = (start, time.time())

    def resume(self):
        """Continue from the paused instant by shifting the start time
        forward by however long the clock was paused."""
        start, paused_at = self._state
        if paused_at is not None:
            now = time.time()
            self._state = (start + (now - paused_at), None)

    def reset(self):
        """Restart at elapsed 0, keeping the current paused state."""
        now = time.time()
        self._state = (now, now if self.paused else None)


class BroadcastChannelManager:
    """Manages broadcast TV-style channels on one shared clock.

    Every channel reads the same broadcast clock, but loops on its own
    content length: a short channel wraps back to its first entry as soon
    as its content ends, independent of the other channels. A per-channel
    offset (set by scrubbing that channel in the web UI) shifts one
    channel's position without moving the others.
    """

    def __init__(self, clock, channel_offsets=None, num_channels=13):
        self._channel_playlists = {}  # Dict: channel_num -> Playlist
        self._channel_durations = {}  # Dict: channel_num -> total_duration
        self._clock = clock
        # channel_num -> seconds added to the clock for that channel.
        # Replaced wholesale on change (copy-on-write) so readers on other
        # threads never see a half-updated dict.
        self._channel_offsets = dict(channel_offsets or {})
        self._default_playlist = None

    def channel_offsets(self):
        return dict(self._channel_offsets)

    def set_channel_offsets(self, offsets):
        self._channel_offsets = dict(offsets)

    def channel_loop_position(self, channel_num):
        """Position within the channel's own loop, or None if it has no
        timed content (empty or ROM-only)."""
        total = self._channel_durations.get(channel_num, 0)
        if total <= 0:
            return None
        offset = self._channel_offsets.get(channel_num, 0.0)
        return (self._clock.elapsed() + offset) % total

    def offset_for_loop_position(self, channel_num, loop_position):
        """Offset that puts the channel at `loop_position` right now."""
        total = self._channel_durations.get(channel_num, 0)
        if total <= 0:
            raise ValueError('channel {0} has no timed content'.format(
                channel_num))
        return (loop_position - self._clock.elapsed()) % total

    def set_channel_playlist(self, channel_num, playlist):
        """Associate a playlist with a channel number (1-13)."""
        self._channel_playlists[channel_num] = playlist
        total_duration = sum(movie.duration for movie in playlist._movies)
        self._channel_durations[channel_num] = total_duration

    def set_default_playlist(self, playlist):
        """Set playlist to use for empty/missing channels."""
        self._default_playlist = playlist

    def get_playlist(self, channel_num):
        """Get playlist for channel, or default if empty/missing."""
        if channel_num in self._channel_playlists:
            playlist = self._channel_playlists[channel_num]
            if playlist.length() > 0:
                return playlist
        return self._default_playlist if self._default_playlist else Playlist([])

    def calculate_broadcast_position(self, channel_num):
        """Calculate what should be playing on this channel at current broadcast time.

        Returns:
            BroadcastSelection, with movie=None if channel empty.
        """
        playlist = self.get_playlist(channel_num)
        if playlist.length() == 0:
            return BroadcastSelection(None, 0)

        # Position within this channel's own loop (None for ROM-only)
        position_in_loop = self.channel_loop_position(channel_num)
        if position_in_loop is None:
            return BroadcastSelection(playlist._movies[0], 0, loop_position=0)

        # Find which video contains this position
        cumulative_time = 0
        for movie in playlist._movies:
            if cumulative_time + movie.duration > position_in_loop:
                seek_offset = position_in_loop - cumulative_time
                return BroadcastSelection(
                    movie, seek_offset, loop_position=position_in_loop
                )
            cumulative_time += movie.duration

        # Float edge: position_in_loop lands exactly on the total
        return BroadcastSelection(playlist._movies[0], 0, loop_position=0)

    def has_channel(self, channel_num):
        """Check if channel has videos."""
        return (channel_num in self._channel_playlists and
                self._channel_playlists[channel_num].length() > 0)
